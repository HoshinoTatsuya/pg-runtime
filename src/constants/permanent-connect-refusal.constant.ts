/**
 * Connection refusals that a retry will not fix: class 28 (wrong password,
 * a role without the login privilege, a pg_hba refusal) and 3D000 (no such database). They come with severity
 * FATAL, but this is the server's answer to the connection, not a break: retrying as
 * `connection-before-work` would only multiply attempts and entries in the server
 * log. Transient ones, 53300 (more connections than `max_connections`) and
 * 57P03 (the server is starting or stopping), are still a break.
 */
export const PERMANENT_CONNECT_REFUSAL = Object.freeze({
  classes: Object.freeze(['28']),
  codes: Object.freeze(['3D000']),
});
