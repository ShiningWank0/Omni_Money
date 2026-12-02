import { apiFetch, isWailsMode } from './api.js'
import { expectJSON, expectVoid, isCount, isString, schema } from './apiResponse.js'
import { draftScalars } from './mcp.js'

const opaqueID = value => isString(value) && /^[A-Za-z0-9_-]+$/.test(value)
const connection = row => schema.object(row) && opaqueID(row.id) && isString(row.label) && isString(row.expires_at)
const tx = row => schema.object(row) && ['account', 'date', 'item'].every(key => isString(row[key])) &&
  (row.time == null || isString(row.time)) && (row.memo == null || isString(row.memo)) &&
  ['income', 'expense'].includes(row.type) && Number.isSafeInteger(row.amount)
const draft = row => schema.object(row) && opaqueID(row.id) && tx(row.transaction) && isCount(row.image_count)

function segment(id) {
  if (!opaqueID(id)) throw new Error('識別子が不正です')
  return id
}

function request(path, signal, method = 'GET', body, expectedUserID) {
  if (isWailsMode) throw new Error('この操作はサーバーモード専用です')
  const options = { method, signal }
  if (body !== undefined) {
    options.headers = { 'Content-Type': 'application/json' }
    options.body = JSON.stringify(body)
  }
  return apiFetch(`/api/mcp/${path}`, options, { reauthOnMarkedForbidden: true, expectedUserID })
}

export async function listMcpConnections(signal) {
  const data = await expectJSON(await request('connections', signal), value =>
    schema.object(value) && Array.isArray(value.connections) && value.connections.every(connection))
  // Never keep a token in the row model, even if the server adds fields.
  return data.connections.map(({ id, label, expires_at }) => ({ id, label, expires_at }))
}

function requestConnection(path, body, signal, ownerId) {
  if (!isString(ownerId) || !ownerId.trim()) throw new Error('許可するアカウントを確認できません')
  return request(path, signal, 'POST', { ...body, expected_user_id: ownerId }, ownerId)
}

export async function issueMcpConnection(label, signal, ownerId) {
  return expectJSON(await requestConnection('connections', { label }, signal, ownerId), value =>
    connection(value) && isString(value.token) && Boolean(value.token))
}

export async function revokeMcpConnection(id, signal) {
  await expectVoid(await request(`connections/${segment(id)}`, signal, 'DELETE'), schema.success)
}

export async function getMcpConsent(challenge, signal) {
  return expectJSON(await request('consent/preview', signal, 'POST', { challenge: segment(challenge) }), value =>
    schema.object(value) && isString(value.client_name) && isString(value.redirect_uri))
}

export async function grantMcpConsent(challenge, label, signal, ownerId) {
  return expectJSON(await requestConnection('consent/approve', { challenge: segment(challenge), label }, signal, ownerId), value =>
    schema.object(value) && isString(value.redirect_uri))
}

export async function denyMcpConsent(challenge, signal) {
  return expectJSON(await request('consent/deny', signal, 'POST', { challenge: segment(challenge) }), value =>
    schema.object(value) && isString(value.redirect_uri))
}

export async function listMcpDrafts(signal) {
  const data = await expectJSON(await request('drafts', signal), value =>
    schema.object(value) && Array.isArray(value.drafts) && value.drafts.every(draft))
  return data.drafts.map(({ id, transaction, image_count }) => ({ id, transaction: draftScalars(transaction), image_count }))
}

export async function getMcpDraft(id, signal) {
  return expectJSON(await request(`drafts/${segment(id)}`, signal), row =>
    draft(row) && row.id === id && (row.transaction.images == null
      ? row.image_count === 0
      : Array.isArray(row.transaction.images) && row.transaction.images.length === row.image_count))
}

export async function approveMcpDraft(id, transaction, signal) {
  const saved = await expectJSON(await request(`drafts/${segment(id)}/approve`, signal, 'POST',
    { transaction: draftScalars(transaction) }), value => schema.success(value) &&
      (value.transaction === undefined || schema.transaction(value.transaction)))
  return saved.transaction
}

export async function discardMcpDraft(id, signal) {
  await expectVoid(await request(`drafts/${segment(id)}`, signal, 'DELETE'), schema.success)
}
