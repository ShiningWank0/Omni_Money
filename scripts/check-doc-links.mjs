// Validate the relative inline links used by the handbook, offline. Keep the
// index navigable without requiring every page to repeat the directory tree.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const index = 'docs/README.md'
const errors = []

function markdownFiles(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const name = join(dir, entry.name)
    if (entry.isDirectory()) return markdownFiles(name)
    return name.endsWith('.md') ? [name] : []
  })
}

function localLinks(file) {
  const targets = new Set()
  const text = readFileSync(join(root, file), 'utf8')
  let fence = ''
  for (const [i, line] of text.split('\n').entries()) {
    const delimiter = line.trimStart().match(/^(`{3,}|~{3,})/)
    if (delimiter) {
      if (!fence) fence = delimiter[1]
      else if (delimiter[1].startsWith(fence)) fence = ''
      continue
    }
    if (fence) continue
    for (const [, href] of line.matchAll(/\]\(([^()\s]+)\)/g)) {
      if (href.startsWith('#') || /^[a-z][\w+.-]*:/i.test(href)) continue
      const path = resolve(root, dirname(file), href.split('#')[0])
      if (!existsSync(path)) errors.push(`${file}:${i + 1}: ${href}`)
      targets.add(path)
    }
  }
  return targets
}

const pages = markdownFiles('docs')
const indexed = localLinks(index)
for (const page of pages) {
  if (page === index) continue
  if (!indexed.has(resolve(root, page)) &&
      !(dirname(page) === join('docs', 'releases') && indexed.has(resolve(root, dirname(page))))) {
    errors.push(`文書目次にリンクがありません: ${page}`)
  }
  localLinks(page)
}
for (const file of ['README.md', 'Agent.md', 'frontend/README.md', 'build/README.md']) localLinks(file)
if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
}
