// tapcap — stream a Core Audio process tap to stdout.
//
//   tapcap --list              JSON {apps:[…], audio:[…]} on stdout
//   tapcap --all               tap all system audio
//   tapcap --pids=<a,b,c>      tap a stereo mixdown of these processes
//
// Streaming modes: one JSON "format" line on stderr, then interleaved
// float32 little-endian frames on stdout. stdin accepts "pids=<a,b,c>" lines
// (in --pids mode) to change the tapped processes in place. Errors are JSON
// lines on stderr followed by exit codes: badArgs 2, permission 3,
// noProcess 4, tapFailed 5. SIGTERM/SIGINT/EPIPE → clean teardown, exit 0.

#import <AppKit/AppKit.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#include <libproc.h>
#include <stdatomic.h>
#include <signal.h>
#include <unistd.h>
#include <errno.h>
#include <pthread.h>
#include <spawn.h>
#include <dlfcn.h>
#include <mach-o/dyld.h>

extern char **environ;

static void emitJSON(NSDictionary *obj) {
  NSData *d = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
  fwrite(d.bytes, 1, d.length, stderr);
  fputc('\n', stderr);
  fflush(stderr);
}

static const char *fourcc(OSStatus s, char buf[16]) {
  UInt32 be = CFSwapInt32HostToBig((UInt32)s);
  char *c = (char *)&be;
  if (isprint(c[0]) && isprint(c[1]) && isprint(c[2]) && isprint(c[3])) snprintf(buf, 16, "'%.4s'", c);
  else snprintf(buf, 16, "%d", (int)s);
  return buf;
}

static void die(NSString *code, int exitCode, NSString *message) {
  emitJSON(@{@"event": @"error", @"code": code, @"message": message});
  exit(exitCode);
}

static AudioObjectPropertyAddress addr(AudioObjectPropertySelector sel) {
  return (AudioObjectPropertyAddress){sel, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
}

static NSString *getString(AudioObjectID obj, AudioObjectPropertySelector sel) {
  AudioObjectPropertyAddress a = addr(sel);
  CFStringRef s = NULL;
  UInt32 size = sizeof(s);
  if (AudioObjectGetPropertyData(obj, &a, 0, NULL, &size, &s) != noErr || !s) return nil;
  return (__bridge_transfer NSString *)s;
}

static NSArray<NSNumber *> *processObjects(void) {
  AudioObjectPropertyAddress a = addr(kAudioHardwarePropertyProcessObjectList);
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &a, 0, NULL, &size) != noErr) return @[];
  UInt32 n = size / sizeof(AudioObjectID);
  AudioObjectID *ids = calloc(n, sizeof(AudioObjectID));
  NSMutableArray *out = [NSMutableArray array];
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &size, ids) == noErr) {
    for (UInt32 i = 0; i < size / sizeof(AudioObjectID); i++) [out addObject:@(ids[i])];
  }
  free(ids);
  return out;
}

static AudioObjectID processObjectForPID(pid_t pid) {
  AudioObjectPropertyAddress a = addr(kAudioHardwarePropertyTranslatePIDToProcessObject);
  AudioObjectID obj = kAudioObjectUnknown;
  UInt32 size = sizeof(obj);
  AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, sizeof(pid), &pid, &size, &obj);
  return obj;
}

static int runList(void) {
  NSMutableArray *apps = [NSMutableArray array];
  for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
    if (app.activationPolicy != NSApplicationActivationPolicyRegular || !app.bundleIdentifier) continue;
    [apps addObject:@{@"pid": @(app.processIdentifier), @"bundleId": app.bundleIdentifier,
                      @"name": app.localizedName ?: app.bundleIdentifier}];
  }
  NSMutableArray *audio = [NSMutableArray array];
  for (NSNumber *o in processObjects()) {
    AudioObjectID obj = o.unsignedIntValue;
    pid_t pid = -1;
    UInt32 running = 0;
    UInt32 size = sizeof(pid);
    AudioObjectPropertyAddress a = addr(kAudioProcessPropertyPID);
    if (AudioObjectGetPropertyData(obj, &a, 0, NULL, &size, &pid) != noErr) continue;
    a = addr(kAudioProcessPropertyIsRunningOutput);
    size = sizeof(running);
    AudioObjectGetPropertyData(obj, &a, 0, NULL, &size, &running);
    NSString *bundle = getString(obj, kAudioProcessPropertyBundleID) ?: @"";
    NSString *name = [NSRunningApplication runningApplicationWithProcessIdentifier:pid].localizedName;
    if (!name) {
      char buf[PROC_PIDPATHINFO_MAXSIZE] = {0};
      proc_name(pid, buf, sizeof(buf));
      name = [NSString stringWithUTF8String:buf] ?: @"";
    }
    [audio addObject:@{@"pid": @(pid), @"bundleId": bundle, @"name": name, @"isRunningOutput": @((BOOL)(running != 0))}];
  }
  NSData *d = [NSJSONSerialization dataWithJSONObject:@{@"apps": apps, @"audio": audio} options:0 error:nil];
  fwrite(d.bytes, 1, d.length, stdout);
  fflush(stdout);
  return 0;
}

#define RING_BYTES (8u << 20)
static uint8_t *gRing;
static _Atomic uint64_t gHead;  // bytes written by producer
static _Atomic uint64_t gTail;  // bytes consumed by writer
static _Atomic uint64_t gDropped;
static _Atomic uint64_t gCallbacks;
static dispatch_semaphore_t gDataReady;

static inline void ringPush(const void *src, uint32_t n) {
  uint64_t head = atomic_load_explicit(&gHead, memory_order_relaxed);
  uint64_t tail = atomic_load_explicit(&gTail, memory_order_acquire);
  if (RING_BYTES - (head - tail) < n) { atomic_fetch_add(&gDropped, n); return; }
  uint32_t off = (uint32_t)(head % RING_BYTES);
  uint32_t first = MIN(n, RING_BYTES - off);
  memcpy(gRing + off, src, first);
  memcpy(gRing, (const uint8_t *)src + first, n - first);
  atomic_store_explicit(&gHead, head + n, memory_order_release);
}

static AudioObjectID gTap = kAudioObjectUnknown;
static AudioObjectID gAggregate = kAudioObjectUnknown;
static AudioDeviceIOProcID gProc = NULL;
static CATapDescription *gDesc;
static UInt32 gChannels = 2;
static BOOL gNonInterleaved = NO;
static UInt32 gSkipBuffers = 0;  // input buffers belonging to the clock device, before the tap's
static _Atomic bool gShuttingDown = false;

static void teardown(void) {
  if (atomic_exchange(&gShuttingDown, true)) return;
  if (gAggregate != kAudioObjectUnknown && gProc) {
    AudioDeviceStop(gAggregate, gProc);
    AudioDeviceDestroyIOProcID(gAggregate, gProc);
  }
  if (gAggregate != kAudioObjectUnknown) AudioHardwareDestroyAggregateDevice(gAggregate);
  if (gTap != kAudioObjectUnknown) AudioHardwareDestroyProcessTap(gTap);
}

static void shutdownAndExit(int code) {
  teardown();
  exit(code);
}

static NSArray<NSNumber *> *objectsForPIDs(NSString *list, BOOL strict) {
  NSMutableArray *objs = [NSMutableArray array];
  for (NSString *part in [list componentsSeparatedByString:@","]) {
    NSString *t = [part stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!t.length) continue;
    pid_t pid = (pid_t)t.intValue;
    AudioObjectID obj = processObjectForPID(pid);
    if (obj == kAudioObjectUnknown) {
      if (strict) die(@"noProcess", 4, [NSString stringWithFormat:@"no audio process for pid %d", pid]);
      continue;
    }
    [objs addObject:@(obj)];
  }
  return objs;
}

static NSString *defaultOutputUID(void) {
  AudioObjectPropertyAddress a = addr(kAudioHardwarePropertyDefaultOutputDevice);
  AudioObjectID dev = kAudioObjectUnknown;
  UInt32 size = sizeof(dev);
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &size, &dev) != noErr) return nil;
  return getString(dev, kAudioDevicePropertyDeviceUID);
}

static AudioObjectID deviceForUID(NSString *uid) {
  AudioObjectPropertyAddress a = addr(kAudioHardwarePropertyTranslateUIDToDevice);
  CFStringRef cf = (__bridge CFStringRef)uid;
  AudioObjectID dev = kAudioObjectUnknown;
  UInt32 size = sizeof(dev);
  AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, sizeof(cf), &cf, &size, &dev);
  return dev;
}

static UInt32 inputStreamCount(AudioObjectID dev) {
  AudioObjectPropertyAddress a = {kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput, kAudioObjectPropertyElementMain};
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(dev, &a, 0, NULL, &size) != noErr) return 0;
  return size / sizeof(AudioObjectID);
}

static UInt32 inputBufferCount(AudioObjectID dev) {
  AudioObjectPropertyAddress a = {kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeInput, kAudioObjectPropertyElementMain};
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(dev, &a, 0, NULL, &size) != noErr || size == 0) return 0;
  AudioBufferList *bl = malloc(size);
  UInt32 n = AudioObjectGetPropertyData(dev, &a, 0, NULL, &size, bl) == noErr ? bl->mNumberBuffers : 0;
  free(bl);
  return n;
}

// The aggregate's input streams are the clock device's own inputs (if it has any,
// e.g. an audio interface's mic/line inputs) followed by the tap's stream. We read
// only the tap's stream. Its rate is the aggregate's: the tap's own
// kAudioTapPropertyFormat can claim 48 kHz while 44.1 kHz is delivered.
static UInt32 gTapStreamIndex = 0;

static AudioStreamBasicDescription deliveredFormat(void) {
  AudioStreamBasicDescription f = {0};
  AudioObjectPropertyAddress a = {kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput, kAudioObjectPropertyElementMain};
  UInt32 size = 0;
  AudioObjectGetPropertyDataSize(gAggregate, &a, 0, NULL, &size);
  UInt32 n = size / sizeof(AudioObjectID);
  if (n > gTapStreamIndex) {
    AudioObjectID *streams = calloc(n, sizeof(AudioObjectID));
    if (AudioObjectGetPropertyData(gAggregate, &a, 0, NULL, &size, streams) == noErr) {
      AudioObjectPropertyAddress fa = addr(kAudioStreamPropertyVirtualFormat);
      UInt32 fsize = sizeof(f);
      AudioObjectGetPropertyData(streams[gTapStreamIndex], &fa, 0, NULL, &fsize, &f);
    }
    free(streams);
  }
  Float64 rate = 0;
  a = addr(kAudioDevicePropertyNominalSampleRate);
  size = sizeof(rate);
  if (AudioObjectGetPropertyData(gAggregate, &a, 0, NULL, &size, &rate) == noErr && rate > 0) f.mSampleRate = rate;
  return f;
}

static void failStatus(NSString *what, OSStatus s) {
  char b[16];
  die(@"tapFailed", 5, [NSString stringWithFormat:@"%@ failed (%s)", what, fourcc(s, b)]);
}

static void emitFormatChange(void) {
  AudioStreamBasicDescription nf = deliveredFormat();
  emitJSON(@{@"event": @"formatChange", @"sampleRate": @((int)nf.mSampleRate), @"channels": @(nf.mChannelsPerFrame)});
}

static void startTap(NSArray<NSNumber *> *processes, BOOL all) {
  gDesc = all ? [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:@[]]
              : [[CATapDescription alloc] initStereoMixdownOfProcesses:processes];
  gDesc.name = @"tapcap";
  gDesc.privateTap = YES;
  gDesc.muteBehavior = CATapUnmuted;

  OSStatus s = AudioHardwareCreateProcessTap(gDesc, &gTap);
  if (s != noErr) failStatus(@"AudioHardwareCreateProcessTap", s);

  NSString *tapUID = gDesc.UUID.UUIDString;
  // TAPCAP_CLOCK_UID: test hook to clock from a specific device (e.g. one with inputs).
  NSString *outUID = getenv("TAPCAP_CLOCK_UID") ? @(getenv("TAPCAP_CLOCK_UID")) : defaultOutputUID();
  if (!tapUID || !outUID) die(@"tapFailed", 5, @"could not read tap or output device UID");

  // Private aggregate: the default output device provides the clock, the tap provides the input.
  NSDictionary *agg = @{
    @kAudioAggregateDeviceNameKey: @"tapcap",
    @kAudioAggregateDeviceUIDKey: NSUUID.UUID.UUIDString,
    @kAudioAggregateDeviceMainSubDeviceKey: outUID,
    @kAudioAggregateDeviceIsPrivateKey: @YES,
    @kAudioAggregateDeviceIsStackedKey: @NO,
    @kAudioAggregateDeviceTapAutoStartKey: @YES,
    @kAudioAggregateDeviceSubDeviceListKey: @[@{@kAudioSubDeviceUIDKey: outUID}],
    @kAudioAggregateDeviceTapListKey: @[@{@kAudioSubTapDriftCompensationKey: @YES, @kAudioSubTapUIDKey: tapUID}],
  };
  s = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)agg, &gAggregate);
  if (s != noErr) failStatus(@"AudioHardwareCreateAggregateDevice", s);

  AudioObjectID clockDev = deviceForUID(outUID);
  gTapStreamIndex = inputStreamCount(clockDev);
  gSkipBuffers = inputBufferCount(clockDev);
  AudioStreamBasicDescription f = deliveredFormat();
  if (f.mFormatID != kAudioFormatLinearPCM || !(f.mFormatFlags & kAudioFormatFlagIsFloat) || f.mBitsPerChannel != 32 || f.mChannelsPerFrame == 0) {
    die(@"tapFailed", 5, [NSString stringWithFormat:@"unexpected stream format (id %u flags %u bits %u ch %u)",
                          f.mFormatID, f.mFormatFlags, f.mBitsPerChannel, f.mChannelsPerFrame]);
  }
  gChannels = MIN(f.mChannelsPerFrame, 16u);
  gNonInterleaved = (f.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;

  // Note: the IO proc is only called while a tapped process is producing sound.
  s = AudioDeviceCreateIOProcIDWithBlock(&gProc, gAggregate, NULL,
      ^(const AudioTimeStamp *now, const AudioBufferList *in, const AudioTimeStamp *inTime,
        AudioBufferList *out, const AudioTimeStamp *outTime) {
    atomic_fetch_add_explicit(&gCallbacks, 1, memory_order_relaxed);
    if (atomic_load_explicit(&gShuttingDown, memory_order_relaxed) || in->mNumberBuffers <= gSkipBuffers) return;
    const AudioBuffer *tapBufs = &in->mBuffers[gSkipBuffers];
    UInt32 nb = in->mNumberBuffers - gSkipBuffers;
    if (!gNonInterleaved) {
      ringPush(tapBufs[0].mData, tapBufs[0].mDataByteSize);  // one interleaved buffer for the tap
    } else {
      // Interleave the tap's planar buffers frame by frame (no allocation on the IO thread).
      UInt32 frames = tapBufs[0].mDataByteSize / sizeof(float);
      float frame[16];
      UInt32 ch = MIN(MIN(nb, gChannels), 16u);
      for (UInt32 i = 0; i < frames; i++) {
        for (UInt32 c = 0; c < ch; c++) frame[c] = ((const float *)tapBufs[c].mData)[i];
        ringPush(frame, ch * sizeof(float));
      }
    }
    dispatch_semaphore_signal(gDataReady);
  });
  if (s != noErr) failStatus(@"AudioDeviceCreateIOProcIDWithBlock", s);

  s = AudioDeviceStart(gAggregate, gProc);
  if (s != noErr) failStatus(@"AudioDeviceStart", s);

  emitJSON(@{@"event": @"format", @"sampleRate": @((int)f.mSampleRate), @"channels": @(gChannels),
             @"sampleType": @"float32le"});

  // Rate changes on our device, or the user switching output device (e.g. AirPods),
  // both end the take: Node stops and saves.
  AudioObjectPropertyAddress ra = addr(kAudioDevicePropertyNominalSampleRate);
  AudioObjectAddPropertyListenerBlock(gAggregate, &ra, dispatch_get_main_queue(),
      ^(UInt32 n, const AudioObjectPropertyAddress *addrs) { emitFormatChange(); });
  AudioObjectPropertyAddress da = addr(kAudioHardwarePropertyDefaultOutputDevice);
  AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &da, dispatch_get_main_queue(),
      ^(UInt32 n, const AudioObjectPropertyAddress *addrs) { emitFormatChange(); });
}

static void updatePIDs(NSString *list) {
  gDesc.processes = objectsForPIDs(list, NO);
  AudioObjectPropertyAddress a = addr(kAudioTapPropertyDescription);
  CATapDescription *d = gDesc;
  OSStatus s = AudioObjectSetPropertyData(gTap, &a, 0, NULL, sizeof(d), &d);
  if (s != noErr) {
    char b[16];
    emitJSON(@{@"event": @"warning", @"message": [NSString stringWithFormat:@"pid update failed (%s)", fourcc(s, b)]});
  }
}

static void *writerThread(void *arg) {
  for (;;) {
    dispatch_semaphore_wait(gDataReady, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC));
    uint64_t tail = atomic_load_explicit(&gTail, memory_order_relaxed);
    uint64_t head = atomic_load_explicit(&gHead, memory_order_acquire);
    while (tail < head) {
      uint32_t off = (uint32_t)(tail % RING_BYTES);
      uint32_t n = (uint32_t)MIN(head - tail, (uint64_t)(RING_BYTES - off));
      ssize_t w = write(STDOUT_FILENO, gRing + off, n);
      if (w < 0) {
        if (errno == EINTR) continue;
        dispatch_async(dispatch_get_main_queue(), ^{ shutdownAndExit(0); });  // EPIPE: reader went away
        return NULL;
      }
      tail += (uint64_t)w;
      atomic_store_explicit(&gTail, tail, memory_order_release);
    }
  }
}

static void *stdinThread(void *arg) {
  char *line = NULL;
  size_t cap = 0;
  while (getline(&line, &cap, stdin) > 0) {
    NSString *s = [[NSString stringWithUTF8String:line] stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet];
    if ([s hasPrefix:@"pids="]) {
      NSString *list = [s substringFromIndex:5];
      dispatch_async(dispatch_get_main_queue(), ^{ updatePIDs(list); });
    }
  }
  free(line);
  return NULL;
}

static dispatch_source_t watchSignal(int sig) {
  signal(sig, SIG_IGN);
  dispatch_source_t src = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, sig, 0, dispatch_get_main_queue());
  dispatch_source_set_event_handler(src, ^{ shutdownAndExit(0); });
  dispatch_resume(src);
  return src;
}

// A command-line tool is normally attributed to the terminal app that launched
// it, and macOS won't prompt for system-audio access on behalf of a terminal
// that doesn't declare NSAudioCaptureUsageDescription. So tapcap re-executes
// itself as its own "responsible" process (it embeds an Info.plist with that
// key), and macOS then asks about tapcap itself, once.

static void becomeResponsibleForSelf(int argc, const char *argv[]) {
  if (getenv("TAPCAP_SELF_RESPONSIBLE")) return;
  int (*disclaim)(posix_spawnattr_t *, int) = dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim");
  if (!disclaim) return;
  char path[PATH_MAX];
  uint32_t size = sizeof(path);
  if (_NSGetExecutablePath(path, &size) != 0) return;
  setenv("TAPCAP_SELF_RESPONSIBLE", "1", 1);
  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETEXEC);  // replace this process: same pid, same stdio
  disclaim(&attr, 1);
  posix_spawn(NULL, path, NULL, &attr, (char *const *)argv, environ);
  // Only reached if the exec failed: carry on as we are.
  posix_spawnattr_destroy(&attr);
}

static void ensurePermission(void) {
  void *tcc = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW);
  int (*preflight)(CFStringRef, CFDictionaryRef) = tcc ? dlsym(tcc, "TCCAccessPreflight") : NULL;
  void (*request)(CFStringRef, CFDictionaryRef, void (^)(BOOL)) = tcc ? dlsym(tcc, "TCCAccessRequest") : NULL;
  if (!preflight || !request) return;  // can't tell; let the tap try
  CFStringRef service = CFSTR("kTCCServiceAudioCapture");
  int state = preflight(service, NULL);
  if (state == 0) return;
  if (state == 2) {
    __block BOOL granted = NO;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    request(service, NULL, ^(BOOL g) { granted = g; dispatch_semaphore_signal(done); });
    dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
    if (granted) return;
  }
  die(@"permission", 3, @"system audio recording not allowed");
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc != 2) die(@"badArgs", 2, @"usage: tapcap --list | --all | --pids=<a,b,c>");
    NSString *arg = [NSString stringWithUTF8String:argv[1]];
    if ([arg isEqualToString:@"--list"]) return runList();

    BOOL all = [arg isEqualToString:@"--all"];
    if (!all && ![arg hasPrefix:@"--pids="]) die(@"badArgs", 2, @"usage: tapcap --list | --all | --pids=<a,b,c>");

    becomeResponsibleForSelf(argc, argv);
    ensurePermission();

    signal(SIGPIPE, SIG_IGN);
    static dispatch_source_t sigs[3];
    sigs[0] = watchSignal(SIGTERM);
    sigs[1] = watchSignal(SIGINT);
    sigs[2] = watchSignal(SIGHUP);
    atexit(teardown);

    gRing = malloc(RING_BYTES);
    gDataReady = dispatch_semaphore_create(0);

    NSArray *procs = all ? @[] : objectsForPIDs([arg substringFromIndex:7], YES);
    startTap(procs, all);

    pthread_t w, r;
    pthread_create(&w, NULL, writerThread, NULL);
    if (!all) pthread_create(&r, NULL, stdinThread, NULL);

    if (getenv("TAPCAP_DEBUG")) {
      dispatch_source_t t = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
      dispatch_source_set_timer(t, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), NSEC_PER_SEC, 0);
      dispatch_source_set_event_handler(t, ^{
        emitJSON(@{@"event": @"debug", @"callbacks": @(atomic_load(&gCallbacks)),
                   @"head": @(atomic_load(&gHead)), @"tail": @(atomic_load(&gTail)), @"dropped": @(atomic_load(&gDropped))});
      });
      dispatch_resume(t);
      static dispatch_source_t keep; keep = t;
    }
    dispatch_main();
  }
}
