import { EventEmitter } from 'node:events';

const ESC = 0x1b;
const CTRL_C = 0x03;

// Byte-level state machine for a raw-mode TTY:
//   ground → ESC → (timeout: 'esc') | '[' or 'O' → seq (until final byte 0x40–0x7e) | other byte → Alt combo, ignored
export class KeyParser extends EventEmitter {
  #state = 'ground';
  #timer = null;
  #escTimeoutMs; #setTimer; #clearTimer;

  constructor({ escTimeoutMs = 30, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    super();
    this.#escTimeoutMs = escTimeoutMs;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
  }

  #cancelTimer() {
    if (this.#timer !== null) { this.#clearTimer(this.#timer); this.#timer = null; }
  }

  #armTimer() {
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      if (this.#state === 'esc') { this.#state = 'ground'; this.emit('esc'); }
    }, this.#escTimeoutMs);
  }

  feed(chunk) {
    for (const byte of chunk) {
      if (byte === CTRL_C) {
        this.#cancelTimer();
        this.#state = 'ground';
        this.emit('ctrlc');
        continue;
      }
      switch (this.#state) {
        case 'ground':
          if (byte === ESC) { this.#state = 'esc'; this.#armTimer(); }
          else if (byte >= 0x20 && byte < 0x7f) this.emit('char', String.fromCharCode(byte));
          break;
        case 'esc':
          this.#cancelTimer();
          if (byte === ESC) { this.emit('esc'); this.#armTimer(); }
          else if (byte === 0x5b || byte === 0x4f) this.#state = 'seq';
          else this.#state = 'ground';
          break;
        case 'seq':
          if (byte >= 0x40 && byte <= 0x7e) this.#state = 'ground';
          break;
      }
    }
  }
}
