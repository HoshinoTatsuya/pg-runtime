# Security policy

pg-runtime returns connections to a shared pool. A vulnerability is a connection that goes back to
the pool with state of the previous user (a role, an RLS context setting, `search_path`, an open
transaction), a commit reported as done when its outcome is unknown, or a setting name or value
that reaches SQL as text.

## Reporting

Please report vulnerabilities privately through GitHub: the **Security** tab of this repository,
**Report a vulnerability** (a private security advisory). Do not open a public issue or pull request
for state that crosses to another pool user or SQL that runs unintended.

A useful report says which version, which entry point, the drizzle-orm or pg version, the Postgres
version, whether a transaction pooler (PgBouncer) is in between, and the smallest scenario that
shows it. A scenario in the style of `repro/` is the fastest way to show it.

## What to expect

- An acknowledgement within 7 days.
- A fix, or an explanation of why the behaviour is intended, within 30 days of the acknowledgement;
  a limit the README documents is not a vulnerability unless the report shows the documentation is
  wrong.
- A release with a CHANGELOG entry that credits the reporter, unless they ask not to be named, and a
  published advisory once the fixed version is on npm.

## Supported versions

Only the latest release on npm gets fixes. The package is pre-1.0, so a fix may come in a minor
version that changes the API; such a version has a **Migration** section in the CHANGELOG.
