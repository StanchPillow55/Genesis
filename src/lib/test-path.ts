/**
 * True for a test file, by name (a.test.ts, a.spec.js, test_a.py, a_test.py, a_test.go,
 * conftest.py) or by folder (test/, tests/, __tests__/).
 */
export function isTestPath(file: string): boolean {
  return (
    /(^|\/)(tests?|__tests__)\//.test(file) ||
    /(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/.test(file) ||
    /(^|\/)(test_[^/]*|[^/]+_test|conftest)\.py$/.test(file) ||
    /(^|\/)[^/]+_test\.go$/.test(file)
  );
}
