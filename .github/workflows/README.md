# Publishing to npm

Run **Publish to NPM** manually in GitHub Actions. The workflow builds and typechecks the selected workspaces before publishing.

| Target | Packages under `@supergrowthai` |
| --- | --- |
| `lib` | `oneapi`, `mq`, `tq` |
| `packages` | `next-blog-types`, `next-blog-ui`, `next-blog` |
| `both` | All six packages |

`canary` publishes a real prerelease tagged with the short commit SHA under the `canary` dist-tag. Repeating the same commit can cause version conflicts. The `beta` and `latest` runs increment the prerelease or patch version respectively and push the version changes back to the selected branch.

Configure two [npm trusted publishers](https://docs.npmjs.com/trusted-publishers/) for each package. For both, select GitHub Actions, repository `captadexp/next-blog`, workflow `npm-publish.yml`, and allow publishing. Use `Preview` for canary and beta releases and `Production` for latest. Bun packs the workspaces and npm publishes the tarballs using GitHub OIDC.
