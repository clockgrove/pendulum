# Security policy

Report a suspected vulnerability privately through GitHub's [private vulnerability reporting](https://github.com/clockgrove/pendulum/security/advisories/new) for this repository, never in a public issue or pull request. Include the version or commit, the affected path, and steps that reproduce it with synthetic data.

## Response targets

- **Acknowledgement:** within 3 business days of your report, on the advisory.
- **Initial assessment:** within 7 days: whether we can reproduce it, how severe we judge it, and what we plan to do.

## Supported versions

- **1.x:** the latest 1.x release gets security fixes; until 1.0.0 ships, that is the latest 1.0.0 release candidate. 0.10.x and every earlier release do not.

Upgrade to the latest release to take a fix.

## Limits of Pendulum's protections

- **Masking stops accidents, not a hostile agent holding a secret.** Pendulum redacts every secret it holds (model credentials, tokens it mints or reads, worker secrets) from its log, the text it writes to GitHub, its usage records and its push check. An agent whose shell holds a secret can still encode, split or send it in a form no mask matches. Hand the agent only secrets you could accept it leaking; the sandbox's network allowlist, not masking, is what keeps them from leaving.
- **The local token check cannot see account or organization permissions.** Local mode refuses a token that is not fine-grained, that lists another private repository, or that a write probe shows can write to another repository it lists. GitHub shows that check neither the account-level permissions a fine-grained token was granted (its gists, its SSH and GPG keys, its followers) nor the organization-level ones (members, projects, webhooks, settings). Grant the local token only the permissions [docs/LOCAL.md](docs/LOCAL.md) names: its repository permissions, and no account or organization permission beyond the optional Projects one.
