import { describe, expect, it } from "vitest";
import { readGitApi } from "./gitApi";

describe("readGitApi", () => {
  it("returns the API of an active git extension", () => {
    const api = { repositories: [] };

    expect(readGitApi({ exports: { getAPI: () => api } })).toBe(api);
  });

  it("returns undefined when the git extension is not installed", () => {
    expect(readGitApi(undefined)).toBeUndefined();
  });

  it("returns undefined when the git extension is not activated yet", () => {
    expect(readGitApi({ exports: undefined })).toBeUndefined();
  });

  it("returns undefined when git is disabled and getAPI throws", () => {
    const disabledExtension = {
      exports: {
        getAPI: (): never => {
          throw new Error("Git model not found");
        },
      },
    };

    expect(readGitApi(disabledExtension)).toBeUndefined();
  });
});
