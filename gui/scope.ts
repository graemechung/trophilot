export interface WindowScope {
  server: string;
  directory: string;
  sessionID?: string;
}

function clean(value: unknown): value is string {
  return typeof value === "string" && !!value && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}
export function serverKey(key: string) {
  const address = key.replace(/^https?:\/\//i, "");
  return (
    !address.includes("://") &&
    !address.includes("//") &&
    /^(?:[a-z0-9][a-z0-9._:-]*|\[[a-f0-9:.]+\](?::\d+)?)(?:\/[a-z0-9._~%/-]*)?$/i.test(address)
  );
}
export function identify(ctx: WindowContext): WindowScope | undefined {
  try {
    if (!["1.22", "1.23"].includes(ctx.contract) || typeof ctx.services.Server.RpcAsync !== "function") return;
    const route = ctx.services.App.Route();
    const server = route.server === "sidecar" ? "local" : route.server;
    const { directory, sessionId: sessionID } = route;
    if (!clean(server) || !serverKey(server) || !clean(directory)) return;
    if (route.kind !== "session") {
      if (["settings", "home", "draft"].includes(route.kind) && sessionID === undefined) return { server, directory };
      return;
    }
    if (!clean(sessionID) || sessionID.length > 256 || /[\s*@]/.test(sessionID)) return;
    const session = ctx.services.Sessions.Routed();
    if (session?.id === sessionID && session.directory === directory && session.serverId === server)
      return { server, directory, sessionID };
  } catch {
    /* No inferred session or server. */
  }
}
export function sameScope(a?: WindowScope, b?: WindowScope) {
  return a?.server === b?.server && a?.directory === b?.directory && a?.sessionID === b?.sessionID;
}
export function matches(scope: WindowScope | undefined, props: SessionHeaderSlotProps) {
  return (
    !!scope?.sessionID &&
    props.active !== false &&
    scope.sessionID === props.sessionId &&
    scope.directory === props.directory &&
    (!props.server || scope.server === (props.server === "sidecar" ? "local" : props.server))
  );
}
