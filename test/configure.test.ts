import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { addProject, DEFAULT_HUB, load, removeProject, roomName, save, sessionFor } from '../src/configure.ts'

test('Raumnamen wie der Hub sie annimmt', () => {
  assert.equal(roomName('Mein Shop'), 'mein-shop')
  assert.equal(roomName('Büro-Tool Größe'), 'buero-tool-groesse')
  assert.equal(roomName('Café'), 'cafe')
  assert.equal(roomName('***'), 'projekt')
  const long = roomName('a'.repeat(40))
  assert.ok(/^[a-z0-9][a-z0-9-]{0,31}$/.test(long))
})

test('Projekte hinzufügen, eindeutig halten, entfernen, speichern', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-'))
  const file = join(dir, 'connector.json')
  const c = load(file)
  assert.equal(c.hub, DEFAULT_HUB)
  assert.equal(addProject(c, '/x/shop').room, 'shop')
  assert.equal(addProject(c, '/y/shop').room, 'shop-2')
  assert.equal(addProject(c, '/x/shop', 'Laden').room, 'shop') // gleicher Ordner: nur umbenannt
  assert.equal(c.projects.length, 2)
  assert.equal(c.projects[0].name, 'Laden')
  save(file, c)
  const again = load(file)
  assert.deepEqual(again.projects.map((p) => p.room), ['shop', 'shop-2'])
  assert.ok(removeProject(again, 'shop-2'))
  assert.ok(removeProject(again, '/x/shop'))
  assert.equal(again.projects.length, 0)
})

test('Sitzung zum Ordner finden, auch aus Unterordnern', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-'))
  const state = join(dir, 'sessions.json')
  const c = load(join(dir, 'x.json'))
  addProject(c, '/p/shop')
  addProject(c, '/p/shop/admin', 'Admin')
  assert.equal(sessionFor(c, '/p/shop', state).id, undefined) // noch keine Sitzung
  writeFileSync(state, JSON.stringify({ shop: 'id-1', admin: 'id-2' }))
  assert.equal(sessionFor(c, '/p/shop/src', state).id, 'id-1')
  assert.equal(sessionFor(c, '/p/shop/admin/x', state).id, 'id-2')
  assert.equal(sessionFor(c, '/p/other', state).project, undefined)
})
