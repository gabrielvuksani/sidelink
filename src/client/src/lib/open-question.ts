import { Store } from './store';

/** One question at a time. A second one gets a "no", so the one somebody is reading never turns into another one. */
export class OpenQuestion<Q> {
  readonly now = new Store<Q | null>(null);
  private settle: ((isYes: boolean) => void) | null = null;

  readonly ask = (question: Q): Promise<boolean> => {
    if (this.settle) return Promise.resolve(false);
    return new Promise((settle) => {
      this.settle = settle;
      this.now.set(question);
    });
  };

  readonly answer = (isYes: boolean): void => {
    const { settle } = this;
    this.settle = null;
    this.now.set(null);
    settle?.(isYes);
  };
}
