/**
 * Single-word status labels that prefix user-facing terminal output. Keeping
 * them in one place makes the vocabulary consistent and greppable across
 * commands and error paths.
 */
export enum Label {
  Error = "[Error]",
  Info = "[Info]",
  Success = "[Success]",
  DryRun = "[Dry-run]",
}
