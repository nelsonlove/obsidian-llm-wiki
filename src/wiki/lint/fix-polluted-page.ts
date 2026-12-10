import { EngineContext } from '../../types';
import { escapeRegex } from './utils';
import { heldWikiRootPaths, rootOf, wikiRelPath } from '../../core/wiki-roots';

export async function fixPollutedPage(
  ctx: EngineContext,
  oldPath: string,
  newBasename: string
): Promise<string> {
  // Link forms strip only a leading home prefix, and the renamed page stays in
  // its own folder: a page in another wiki folder keeps that folder.
  const oldRel = wikiRelPath(oldPath, ctx.settings.wikiFolder);
  const newPath = `${oldPath.split('/').slice(0, -1).join('/')}/${newBasename}.md`;
  const newRel = wikiRelPath(newPath, ctx.settings.wikiFolder);

  // One `entities|concepts/<slug>` path per wiki: a rename that makes the
  // same path in a second wiki folder leaves a link to it resolving to
  // either page by suffix (`core/wiki-roots.ts`).
  const roots = heldWikiRootPaths(ctx);
  const ownRoot = rootOf(newPath, roots);
  const inRoot = ownRoot === null ? '' : newPath.slice(ownRoot.length + 1);
  if (/^(entities|concepts)\//.test(inRoot)) {
    for (const r of roots) {
      if (r === ownRoot) continue;
      if ((await ctx.tryReadFile(`${r}/${inRoot}`)) !== null) {
        return `cannot fix ${oldRel}: ${inRoot} already exists in another wiki folder`;
      }
    }
  }

  const existingAtNew = await ctx.tryReadFile(newPath);
  if (existingAtNew !== null) {
    console.debug(`fixPollutedPage: clean path already exists, merging ${oldRel} → ${newRel}`);
    await ctx.createOrUpdateFile(newPath, existingAtNew);
    await ctx.deleteFile(oldPath);
    return `merged ${oldRel} → ${newRel} (clean path existed)`;
  }

  const oldContent = await ctx.tryReadFile(oldPath);
  if (oldContent === null) {
    return `cannot fix ${oldRel}: file not found`;
  }

  await ctx.createOrUpdateFile(newPath, oldContent);
  await ctx.deleteFile(oldPath);

  const allPages = await ctx.getExistingWikiPages();
  let updatedCount = 0;
  for (const page of allPages) {
    const content = await ctx.tryReadFile(page.path);
    if (!content) continue;

    // Both forms a page is linked by: home-relative, and (with more than one
    // wiki folder) its full vault path.
    const oldForms = [...new Set([oldRel, oldPath.replace(/\.md$/, '')])].map(escapeRegex).join('|');
    const newContent = content
      .replace(new RegExp(`\\[\\[(?:${oldForms})\\|([^\\]]+)\\]\\]`, 'g'), (_m, display: string) => `[[${newRel}|${display}]]`)
      .replace(new RegExp(`\\[\\[(?:${oldForms})\\]\\]`, 'g'), () => `[[${newRel}]]`);

    if (content !== newContent) {
      await ctx.createOrUpdateFile(page.path, newContent);
      updatedCount++;
    }
  }

  return `renamed ${oldRel} → ${newRel} (${updatedCount} pages updated)`;
}
