// AudioWorklet processor: buffers input into fixed-size chunks and forwards
// them to the main thread. Runs off the main thread so capture never jank.
//
// The blocks are 4096 samples (~85 ms @ 48 kHz, 256 ms @ 16 kHz): big enough
// that the message rate is ~12/s instead of 75/s. The finished block is
// transferred rather than copied, so a block costs one allocation and no
// structured-clone copy on this thread.
const CHUNK_SIZE = 4096;

class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(CHUNK_SIZE);
    this.index = 0;
    this.active = false;
    this.port.onmessage = (event) => {
      if (event.data === 'start') {
        this.active = true;
        this.index = 0;
      } else if (event.data === 'stop') {
        this.active = false;
        if (this.index > 0) {
          // The tail is partial, so it is sliced once; the slice is then
          // transferred to the main thread with no second copy.
          const tail = this.buffer.slice(0, this.index);
          this.port.postMessage(tail, [tail.buffer]);
          this.index = 0;
        }
        this.port.postMessage('done');
      }
    };
  }

  process(inputs) {
    if (!this.active) return true;
    const input = inputs[0];
    const channel = input && input[0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.index++] = channel[i];
      if (this.index >= this.buffer.length) {
        // Hand the finished block over: the receiver gets this array and this
        // thread keeps no reference to it, so the only copy is the transfer.
        // A fresh scratch buffer is allocated for the next block.
        this.port.postMessage(this.buffer, [this.buffer.buffer]);
        this.buffer = new Float32Array(CHUNK_SIZE);
        this.index = 0;
      }
    }
    return true;
  }
}

registerProcessor('recorder-processor', RecorderProcessor);
