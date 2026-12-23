/** 改行が届くまでは断片を保持し、完成した行だけを一度連結する。 */
export class JsonlFramer {
    #onLine;
    #fragments = [];
    constructor(onLine) {
        this.#onLine = onLine;
    }
    push(chunk) {
        let start = 0;
        let end;
        while ((end = chunk.indexOf("\n", start)) !== -1) {
            const fragment = chunk.slice(start, end);
            const line = this.#fragments.length ? this.#fragments.join("") + fragment : fragment;
            this.#fragments = [];
            this.#onLine(line);
            start = end + 1;
        }
        if (start < chunk.length)
            this.#fragments.push(chunk.slice(start));
    }
    /** 改行で終わらなかった最後の行を渡す。 */
    flush() {
        if (!this.#fragments.length)
            return;
        const line = this.#fragments.join("");
        this.#fragments = [];
        this.#onLine(line);
    }
}
