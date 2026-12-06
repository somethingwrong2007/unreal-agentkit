/**
 * Encoding, style and Doxygen: the conventions that must survive an agent's write.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import iconv from 'iconv-lite'
import {
  decodeProcessOutput,
  detectEncoding, readTextFile, encodeText, detectStyle, applyStyle,
  readEditorConfig, projectStyle, matchesCharset, writeTextPreservingStyle,
} from '../src/lib/encoding.js'
import { extractDocBlocks, compareDocBlocks, hasDocAbove, docSkeleton, paramNames } from '../src/lib/doxygen.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-enc-test-'))
const project = join(root, 'Proj')
mkdirSync(project, { recursive: true })

// 1) BOM detection is authoritative
{
  const plain = Buffer.from('void A();', 'utf8')
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), plain])
  assert.equal(detectEncoding(plain).label, 'utf8')
  assert.equal(detectEncoding(bom).label, 'utf8-bom')
  assert.equal(detectEncoding(bom).bom, true)
  ok('UTF-8 and UTF-8 BOM are distinguished')
}

// 2) a UTF-16 file without a BOM is recognised as the C4821 case
{
  const utf16 = Buffer.from('void A();\n', 'utf16le')
  const detected = detectEncoding(utf16)
  assert.equal(detected.label, 'utf16le')
  assert.equal(detected.bom, false)
  ok('UTF-16 without a BOM is detected from NUL byte positions')
}

// 3) GBK is detected and round-trips byte-identically
{
  const text = '// 中文注释：测试\nvoid Foo();\n'
  const gbk = iconv.encode(text, 'gbk')
  const detected = detectEncoding(gbk)
  assert.ok(['gb18030', 'gbk'].includes(detected.label), `expected a GBK family label, got ${detected.label}`)
  assert.equal(detected.confidence === 'low' || detected.confidence === 'medium', true,
    'ambiguity between CJK encodings is reported, not hidden')
  assert.equal(readTextFile(writeAndRead('gbk.cpp', gbk)).text, text)
  assert.ok(encodeText(text, detected).equals(gbk), 're-encoding reproduces the original bytes')
  ok(`GBK round-trips losslessly (label ${detected.label}, confidence ${detected.confidence})`)
}

/**
 * @param {string} name
 * @param {Buffer} buffer
 * @returns {string}
 */
function writeAndRead(name, buffer) {
  const path = join(project, name)
  writeFileSync(path, buffer)
  return path
}

// 4) BOM state survives a write
{
  const path = join(project, 'bom.h')
  writeFileSync(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('void A();\r\n', 'utf8')]))
  const result = writeTextPreservingStyle({ absolute: path, text: 'void A();\nvoid B();\n' })
  assert.equal(result.encoding.label, 'utf8-bom')
  const bytes = readFileSync(path)
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'the BOM is still there')
  assert.match(bytes.toString('utf8'), /void B\(\)/)
  ok('a BOM file keeps its BOM after a write')
}

// 5) a file without a BOM does not gain one
{
  const path = join(project, 'nobom.h')
  writeFileSync(path, 'void A();\n', 'utf8')
  writeTextPreservingStyle({ absolute: path, text: 'void A();\nvoid C();\n' })
  const bytes = readFileSync(path)
  assert.notEqual(bytes[0], 0xef, 'no BOM was added')
  ok('a UTF-8 file without a BOM does not acquire one')
}

// 6) line endings are restored to the file's own convention
{
  const path = join(project, 'crlf.cpp')
  writeFileSync(path, 'void A()\r\n{\r\n}\r\n', 'utf8')
  writeTextPreservingStyle({ absolute: path, text: 'void A()\n{\n\treturn;\n}\n' })
  const text = readFileSync(path, 'utf8')
  assert.ok(text.includes('\r\n'), 'CRLF was preserved')
  assert.ok(!/[^\r]\n/.test(text), 'no bare LF was introduced')
  ok('a CRLF file stays CRLF even when the agent writes LF')
}

// 7) indentation follows the file, not the agent
{
  const path = join(project, 'tabs.cpp')
  writeFileSync(path, 'void A()\n{\n\treturn;\n}\n', 'utf8')
  writeTextPreservingStyle({ absolute: path, text: 'void A()\n{\n    return;\n}\n' })
  const text = readFileSync(path, 'utf8')
  assert.match(text, /\n\treturn;/, 'four spaces became one tab')
  ok('space indentation written by an agent becomes the file\'s tabs')
}

// 8) raw string contents are never re-indented
{
  const source = 'const char* S = R"(\n    keep this\n)";\n'
  const applied = applyStyle(source, { eol: 'LF', indent: 'tab', indentSize: 4 }, { eol: 'LF', indent: 'space', indentSize: 4 })
  assert.match(applied.text, /    keep this/, 'inside a raw string the indentation is content')
  ok('a raw string literal is not re-indented')
}

// 9) style detection prefers the majority
{
  assert.deepEqual(detectStyle('\tA\r\n\tB\r\n').indent, 'tab')
  assert.equal(detectStyle('\tA\r\n\tB\r\n').eol, 'CRLF')
  assert.equal(detectStyle('    A\n    B\n').indentSize, 4)
  ok('style detection follows the dominant convention')
}

// 10) .editorconfig is read and applied to new files
{
  writeFileSync(join(project, '.editorconfig'), [
    'root = true',
    '',
    '[*]',
    'charset = utf-8-bom',
    'end_of_line = crlf',
    'indent_style = tab',
    'indent_size = 4',
    '',
  ].join('\n'), 'utf8')

  const config = readEditorConfig(project)
  assert.equal(config.charset, 'utf-8-bom')
  assert.equal(config.endOfLine, 'crlf')
  assert.equal(config.indentStyle, 'tab')
  assert.equal(config.indentSize, 4)

  const style = projectStyle(project)
  assert.deepEqual(style, { eol: 'CRLF', indent: 'tab', indentSize: 4 })
  ok('.editorconfig is read and becomes the project style')
}

// 11) charset conformance is checked against the declaration
{
  assert.deepEqual(matchesCharset({ label: 'utf8-bom', bom: true, confidence: 'high', reason: '', alternatives: [] }, 'utf-8-bom'), { ok: true })
  const mismatch = matchesCharset({ label: 'gb18030', bom: false, confidence: 'low', reason: '', alternatives: [] }, 'utf-8-bom')
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.reason, /gb18030/)
  ok('a file contradicting the declared charset is reported')
}

// 12) Doxygen blocks are found, plain block comments are not
{
  const text = [
    '/**',
    ' * @brief Does a thing',
    ' * @param x the input',
    ' */',
    'void Foo(int x);',
    '',
    '/* a plain comment, not documentation */',
    'void Bar();',
  ].join('\n')
  const blocks = extractDocBlocks(text)
  assert.equal(blocks.length, 1)
  assert.deepEqual(blocks[0].tags, ['@brief', '@param'])
  ok('only Doxygen blocks count as documentation')
}

// 13) losing a doc block is detected; moving it is not
{
  const before = '/**\n * @brief Keeps this\n */\nvoid Foo();\nvoid Bar();\n'
  const moved = 'void Bar();\n/**\n * @brief Keeps this\n */\nvoid Foo();\n'
  assert.equal(compareDocBlocks(before, moved).lost.length, 0, 'a moved comment is not a loss')

  const removed = 'void Foo();\nvoid Bar();\n'
  const result = compareDocBlocks(before, removed)
  assert.equal(result.lost.length, 1)
  assert.match(result.lost[0].summary, /Keeps this/)
  ok('deleting a doc block is reported, moving it is not')
}

// 14) hasDocAbove looks past attribute lines
{
  const text = '/**\n * @brief X\n */\nUPROPERTY()\nint32 Value;\n'
  assert.equal(hasDocAbove(text, 5), true)
  assert.equal(hasDocAbove('UPROPERTY()\nint32 Value;\n', 2), false)
  ok('a doc above a macro group is found; a bare declaration has none')
}

// 15) a generated skeleton names the real parameters
{
  const names = paramNames('float Amount, const FString& Name = TEXT("")')
  assert.deepEqual(names, ['Amount', 'Name'])

  const skeleton = docSkeleton({ brief: 'Applies damage', params: names, returns: 'whether it applied' })
  assert.match(skeleton, /@brief Applies damage/)
  assert.match(skeleton, /@param Amount/)
  assert.match(skeleton, /@param Name/)
  assert.match(skeleton, /@return whether it applied/)
  ok('a skeleton uses the declared parameter names')
}

// 16) a lossy conversion is refused rather than written
{
  // GB18030 covers all of Unicode, so it is deliberately not the case here: Shift-JIS cannot
  // hold an emoji, and writing one would replace it with a substitution character.
  const shiftJis = { label: 'shift_jis', bom: false, confidence: 'high', reason: 'test', alternatives: [] }
  assert.throws(
    () => encodeText('// \u{1F600}\n', shiftJis),
    /cannot represent|Convert the file/,
    'a lossy write is refused',
  )
  // A character the encoding can hold still round-trips.
  assert.equal(encodeText('// テスト\n', shiftJis).equals(iconv.encode('// テスト\n', 'shift_jis')), true)
  ok('encoding text the target cannot hold is refused, not silently mangled')
}

// 17) compiler output is decoded by its real encoding
{
  const text = 'error C2065: “Broken”: 未声明的标识符'
  assert.equal(decodeProcessOutput(iconv.encode(text, 'gbk')), text,
    'a GBK diagnostic must not become replacement characters')
  assert.equal(decodeProcessOutput(Buffer.from(text, 'utf8')), text)

  // A tail boundary cuts one multi-byte character: the rest must stay UTF-8.
  const utf8 = Buffer.from(text, 'utf8')
  const cut = decodeProcessOutput(utf8.subarray(0, utf8.length - 1))
  assert.ok(cut.includes('未声明的标识'), 'the text survives a cut tail')
  assert.equal((cut.match(/\uFFFD/g) ?? []).length, 1, 'only the cut character is lost')

  assert.equal(decodeProcessOutput(Buffer.alloc(0)), '')
  ok('process output is decoded as GBK or UTF-8, and a cut tail stays UTF-8')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
