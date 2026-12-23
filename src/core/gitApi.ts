interface IVersionedApiExtension<TApi> {
  /** undefined at runtime while the extension is not activated */
  exports: { getAPI(version: 1): TApi } | undefined;
}

/**
 * The built-in git extension's API, or undefined when it is missing, not activated, disabled
 * (`git.enabled: false`) or could not find a git binary — `getAPI` throws in the last two cases.
 */
export function readGitApi<TApi>(extension: IVersionedApiExtension<TApi> | undefined): TApi | undefined {
  try {
    return extension?.exports?.getAPI(1);
  } catch {
    return undefined;
  }
}
