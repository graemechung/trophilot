/**
 * `trophilot/policy`: pure, offline policy evaluation over values the caller
 * supplies. Nothing here registers a hook, reads or writes configuration,
 * requests or refreshes quota, caches a result, schedules a candidate,
 * switches a model or touches a session. Its only link to a backend is the
 * type of the Quota v6 result that `trophilot/quota` validates
 * (`@slkiser/opencode-quota` 6.6.0); that plugin is not a dependency of this
 * package.
 */
export * from "./policy/time";
export * from "./policy/provider-map";
export * from "./policy/quota";
