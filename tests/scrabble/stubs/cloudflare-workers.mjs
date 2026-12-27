// Node stand-in for the Workers runtime module, so worker code can be imported by node:test.
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
