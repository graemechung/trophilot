import { uuid, validInput, validateReply } from "./contracts.ts";
import type { MethodName, Output, Reply } from "./model.ts";
import type { WindowScope } from "./scope.ts";

export class RpcClient {
  private deadlines = new Set<() => void>();
  private ctx: WindowContext;
  private sessionless: boolean;
  constructor(ctx: WindowContext, sessionless = false) {
    this.ctx = ctx;
    this.sessionless = sessionless;
  }
  id() {
    const value = this.ctx.services.System.RandomId();
    if (!uuid(value)) throw Error("HOST_UNSUPPORTED");
    return value;
  }
  dispose() {
    for (const stop of this.deadlines) stop();
    this.deadlines.clear();
  }
  async call<M extends MethodName>(
    { server, directory, sessionID }: WindowScope,
    method: M,
    args: object,
    requestID = this.id(),
  ): Promise<Reply<Output<M>>> {
    if ((this.sessionless && sessionID !== undefined) || "sessionID" in args || "requestID" in args)
      throw Error("INVALID_INPUT");
    const input: unknown = { ...args, ...(sessionID ? { sessionID } : {}), requestID };
    if (!validInput(method, input)) throw Error("INVALID_INPUT");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel!: () => void;
    const deadline = new Promise<never>((_, reject) => {
      cancel = () => reject(Error("TIMEOUT"));
      timer = setTimeout(cancel, 30000);
      this.deadlines.add(cancel);
    });
    try {
      const request = this.ctx.services.Server.RpcAsync<unknown>("trophilot.v1", method, input, {
        server,
        directory,
        timeout: 30,
      });
      const response = await Promise.race([request, deadline]);
      const body = response.json;
      if (
        response.ok !== true ||
        response.status !== 200 ||
        response.error ||
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        !("output" in body) ||
        Object.keys(body).length !== 1 ||
        Object.keys(body)[0] !== "output"
      )
        throw Error("HOST_UNSUPPORTED");
      return validateReply(method, input, body.output);
    } finally {
      clearTimeout(timer);
      this.deadlines.delete(cancel);
    }
  }
}
