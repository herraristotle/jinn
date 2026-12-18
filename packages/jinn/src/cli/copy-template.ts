import fs from "node:fs";
import path from "node:path";
import { materializeTemplateBytes, type TemplateMaterializationInputs } from "../shared/template-materialization.js";

/**
 * Recursively copy template directory contents into dest, skipping files that already exist.
 * Applies template placeholder replacements to .md and .yaml files.
 * Returns list of created file paths.
 */
export function copyTemplateDir(
  srcDir: string,
  destDir: string,
  materialization?: TemplateMaterializationInputs,
): string[] {
  const created: string[] = [];
  if (!fs.existsSync(srcDir)) return created;

  fs.mkdirSync(destDir, { recursive: true });

  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);

    if (entry.isDirectory()) {
      created.push(...copyTemplateDir(srcPath, destPath, materialization));
    } else if (entry.name === ".gitkeep") {
      // skip .gitkeep — directory already created
      continue;
    } else if (!fs.existsSync(destPath)) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (materialization) {
        const content = fs.readFileSync(srcPath);
        fs.writeFileSync(destPath, materializeTemplateBytes(srcPath, content, materialization));
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
      created.push(destPath);
    }
  }
  return created;
}
