import fs from 'node:fs';
import path from 'node:path';
import { normalizeItemFromMarkdown } from './markdown.js';

/**
 * Import legacy Git/Markdown tracker data (`projects.json` + `items/<project>/<ID>.md`)
 * into PostgreSQL idempotently.
 */
export async function importMarkdownDataDir(dataDir, store, logger = console) {
  const resolved = path.resolve(dataDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Data directory not found: ${resolved}`);
  }

  let importedProjects = 0;
  let importedItems = 0;
  let skippedItems = 0;

  const projectsFile = path.join(resolved, 'projects.json');
  if (fs.existsSync(projectsFile)) {
    const parsed = JSON.parse(fs.readFileSync(projectsFile, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : parsed.projects || [];
    for (const p of list) {
      if (!p || !p.slug) continue;
      const existing = await store.getProject(p.slug);
      if (!existing) {
        await store.createProject({
          slug: p.slug,
          name: p.name || p.slug,
          description: p.description || '',
          repo: p.repo || '',
          color: p.color || '#6366f1',
        });
        importedProjects++;
      } else {
        await store.updateProject(p.slug, {
          name: p.name || existing.name,
          description: p.description ?? existing.description,
          repo: p.repo ?? existing.repo,
          color: p.color || existing.color,
        });
      }
    }
  }

  const itemsRoot = path.join(resolved, 'items');
  if (fs.existsSync(itemsRoot)) {
    const files = [];
    const walk = (dir, inferredProject) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, entry.name);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          files.push({ full, inferredProject, idFromFile: entry.name.replace(/\.md$/, '') });
        }
      }
    };
    walk(itemsRoot, null);

    for (const f of files) {
      const content = fs.readFileSync(f.full, 'utf8');
      const item = normalizeItemFromMarkdown(content, {
        id: f.idFromFile,
        project: f.inferredProject || 'general',
      });
      const existing = await store.getItem(item.id);
      if (existing) {
        skippedItems++;
        continue;
      }
      await store.createItem({
        id: item.id,
        project: item.project,
        type: item.type,
        title: item.title,
        status: item.status,
        priority: item.priority,
        labels: item.labels,
        author: item.author,
        body: item.body,
        code_branch: item.code_branch,
        code_pr: item.code_pr,
        chat_id: item.chat_id,
        created_at: item.created_at,
        updated_at: item.updated_at,
      });
      importedItems++;
    }
  }

  if (logger) {
    logger.log(
      `[import] Imported ${importedProjects} project(s), ${importedItems} item(s) (${skippedItems} already existed).`
    );
  }
  return { importedProjects, importedItems, skippedItems };
}
