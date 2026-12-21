/** Git data that names the commit: a ref, or HEAD where it is detached, which a host names `.git/commit`. */
export const namesCommit = (path: string) => /^\.git\/(common\/)?(refs(\/|$)|packed-refs$|logs\/|commit$|(FETCH|ORIG)_HEAD$)/.test(path)
