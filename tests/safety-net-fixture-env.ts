const gitRepositoryKeys = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

export function clearGitRepositoryEnv(env: NodeJS.ProcessEnv): () => void {
  const original = new Map(gitRepositoryKeys.map((key) => [key, env[key]]));
  for (const key of gitRepositoryKeys) delete env[key];
  return () => {
    for (const [key, value] of original) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  };
}

export function fixtureEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  clearGitRepositoryEnv(env);
  return env;
}
