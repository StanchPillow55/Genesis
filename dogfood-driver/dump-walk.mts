import { listProjectFiles } from "../src/lib/project-run";
const root = process.argv[2];
const files = await listProjectFiles(root);
console.log("walk order (capped 40):");
files.forEach((f, i) => console.log(String(i).padStart(2), f.path));
console.log("includes models/__init__.py?", files.some((f) => f.path === "models/__init__.py"));
console.log("includes models/test_adapters.py?", files.some((f) => f.path.startsWith("models/")));
