## Summary

Add `star-dust00/dsh-git-statusline` to the Git category. Its independently named package is `dsh-git-statusline-plus` (Git statusline Plus).

## Fork provenance and added behavior

This is an attributed MIT fork of `pinzza/dsh-git-statusline`, which is already listed. The original author's license and GitHub fork relationship are retained. This request does not edit or replace the upstream entry.

The fork adds bounded child-repository discovery, per-repository rotation and a compact menu, event-driven tracked-change counts, low-frequency upstream refresh into private refs, explicit HTTP target confirmation, and redacted in-memory diagnostics. It has no install-time scripts and does not perform pull or push.

## Verification and limitations

- Adaptation baseline: DSH 0.4.0-rc.2, Cordis 4.3.0.
- Production Host code passed integration with published target Cordis, Loader and Connection modules: real Client RPC → HTTP → Connection bridge → plugin → local Git. Gateway coexists on its own `/api` interceptor.
- Component preview uses production Client code and published target React with example data. It is not a screenshot proving full DSH acceptance.
- Current full application and private credential validation status is documented in `docs/VALIDATION.md`; do not describe incomplete checks as passed.

## Before sending this draft

- [ ] Merge the plugin changes into the listed repository's default branch.
- [ ] Complete the target-profile validation checklist or accurately retain its limitations.
- [ ] Add the `dsh-plugin` topic.
- [ ] Publish the intended release and verify its downloadable package if advertising it.
- [ ] Verify that `url`, `name`, YAML filename, icon URL and package repository metadata use the actual repository name after any rename.
- [ ] Add only `data/plugins/star-dust00__dsh-git-statusline.yml` to this catalog PR; do not modify generated READMEs or upstream entries.

This file is a draft, not evidence that a PR or release has been created.
