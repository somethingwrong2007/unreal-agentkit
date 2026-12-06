/**
 * Engine API lookup: the three answers it must give, and the wrong answer it must not.
 *
 * A synthetic engine tree keeps this independent of any install — and lets the test state the shapes
 * that actually caused wrong answers: a namespace, a forward declaration, a member that does not exist.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveModuleDirs, findType, findMember, searchDeclarations } from '../src/lib/engine-api.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-engine-api-'))
const publicDir = join(root, 'Engine', 'Source', 'Runtime', 'FakeMod', 'Public')
mkdirSync(publicDir, { recursive: true })

writeFileSync(join(publicDir, 'FakeWidget.h'), `
#pragma once

/** A forward declaration, which is not an answer to "where is this type". */
struct FAux;

/**
 * Does a thing. The comment is often the part that matters.
 */
class FAKEMOD_API FFakeWidget
{
public:
	/** Takes a screenshot. Note that the format is BGRA. */
	FAKEMOD_API bool TakeScreenshot(const int InWidth);

	FAKEMOD_API bool TakeScreenshot(const int InWidth, const int InHeight);
};
`.trimStart(), 'utf8')

writeFileSync(join(publicDir, 'ImageCore.h'), `
#pragma once

namespace EFakeFormat
{
	enum Type { BGRA8, RGBA8 };
}

struct FFakeImage
{
	int Width;
};
`.trimStart(), 'utf8')

const engineRoot = root
const dirs = resolveModuleDirs({ engineRoot, modules: ['FakeMod', 'Missing'] })

// 1) only modules that exist contribute a directory
{
  assert.equal(dirs.length, 1)
  assert.equal(dirs[0].module, 'FakeMod')
  ok('an unknown module contributes no directory')
}

// 2) a class is found through its own header, with its doc comment
{
  const result = findType({ engineRoot, dirs, name: 'FFakeWidget' })
  assert.equal(result.hits.length, 1)
  const hit = result.hits[0]
  assert.equal(hit.kind, 'class')
  assert.equal(hit.header, 'FakeWidget.h')
  assert.equal(hit.module, 'FakeMod')
  assert.match(hit.declaration, /class FAKEMOD_API FFakeWidget/)
  assert.match(String(hit.doc), /Does a thing/)
  ok('a class resolves with its header, module and doc comment')
}

// 3) a namespace is a type, and is not reported as missing
{
  const result = findType({ engineRoot, dirs, name: 'EFakeFormat' })
  assert.equal(result.hits.length, 1)
  assert.equal(result.hits[0].kind, 'namespace')
  ok('a namespace resolves, because FSlateApplication-era lookups miss it otherwise')
}

// 4) a forward declaration is never returned as the type
{
  const result = findType({ engineRoot, dirs, name: 'FAux' })
  // `FAux` only exists as `struct FAux;`, so the honest answer is "not found".
  assert.equal(result.hits.length, 0, 'a forward declaration is not a definition')
  ok('a forward declaration alone does not satisfy a type lookup')
}

// 5) a type sharing another type's header is still found
{
  const result = findType({ engineRoot, dirs, name: 'FFakeImage' })
  assert.equal(result.hits.length, 1)
  assert.equal(result.hits[0].header, 'ImageCore.h')
  ok('a type that shares a header with others resolves by the file-name fallback')
}

// 6) member overloads are returned, scoped to the owner's own header
{
  const result = findMember({ engineRoot, dirs, owner: 'FFakeWidget', member: 'TakeScreenshot' })
  assert.equal(result.hits.length, 2, 'both overloads')
  assert.ok(result.hits.every((hit) => hit.header === 'FakeWidget.h'))
  assert.match(String(result.hits[0].doc), /BGRA/, 'the doc comment travels with the declaration')
  ok('member overloads resolve inside the owner header, with their comments')
}

// 7) a member that does not exist is said so, not guessed
{
  const result = findMember({ engineRoot, dirs, owner: 'FFakeWidget', member: 'Resize' })
  assert.equal(result.hits.length, 0)
  assert.equal(result.notFoundOnOwner, true, 'the caller can tell "no such member" from "not found"')
  ok('a missing member is reported as missing on the owner')
}

// 8) an unknown owner is its own answer
{
  const result = findMember({ engineRoot, dirs, owner: 'FNoSuchType', member: 'Anything' })
  assert.equal(result.unresolvedOwner, true)
  ok('an unknown owner is distinguished from an unknown member')
}

// 9) a keyword search finds declarations and reports its bound
{
  const result = searchDeclarations({
    dirs,
    pattern: /screenshot/i,
    limit: 5,
  })
  assert.ok(result.hits.length >= 1)
  assert.equal(typeof result.truncated, 'boolean')
  ok('a keyword search returns declarations with its truncation state')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
