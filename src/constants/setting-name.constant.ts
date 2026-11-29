/** A Postgres setting name: `lock_timeout`, `app.tenant_id`. The name goes as a parameter; the check is against typos. */
export const SETTING_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/;
