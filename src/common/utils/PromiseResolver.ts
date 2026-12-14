export class PromiseResolver<T> {
    private _resolve!: (value: T) => void;
    private _reject!: (reason?: any) => void;
    private _isSettled = false;

    promise: Promise<T> = new Promise((resolve, reject) => {
        this._resolve = resolve;
        this._reject = reject;
    });

    resolve(value: T): void {
        this._resolve(value);
        this._isSettled = true;
    }

    reject(reason?: any): void {
        this._reject(reason);
        this._isSettled = true;
    }

    get isSettled() {
        return this._isSettled;
    }
}
