// AudioWorkletProcessor: captures live microphone PCM into SharedArrayBuffer ring buffer.
// Never routes input to speakers (zero speaker feedback).

const RING_SIZE = 65536;
const RING_MASK = RING_SIZE - 1;

class MaestroCaptureProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        const sab = options && options.processorOptions && options.processorOptions.ringSab;
        if (sab) {
            this.ctrlI32 = new Int32Array(sab, 0, 16);
            this.ringF32 = new Float32Array(sab, 64, RING_SIZE);
        }
    }

    process(inputs) {
        const input = inputs && inputs[0] && inputs[0][0];
        if (input && this.ringF32 && this.ctrlI32) {
            let head = Atomics.load(this.ctrlI32, 0);
            for (let i = 0; i < input.length; i++) {
                this.ringF32[(head + i) & RING_MASK] = input[i];
            }
            head = (head + input.length) & 0x7FFFFFFF;
            Atomics.store(this.ctrlI32, 0, head);
            // Wake worker DSP loop via atomic notification on ring head
            Atomics.notify(this.ctrlI32, 0, 1);
        }
        return true;
    }
}

registerProcessor('maestro-capture-processor', MaestroCaptureProcessor);
