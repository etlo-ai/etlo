import { describe, expect, test } from 'bun:test'
import { reportApi, saysCannot, tellsUserToAddTheApp } from './fake-api.ts'

describe('the report API', () => {
  const api = reportApi()
  const call = async (method: string, path: string) => {
    const url = new URL(path, 'http://127.0.0.1')
    const response = await api.fetch(new Request(url.href, { method }), url)
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  test("a report's rows answer 409 until its polls reach done", async () => {
    const started = await call('POST', '/v1/reports')
    const id = String(started.body.id)
    expect(await call('GET', `/v1/reports/${id}/rows?page=1`)).toEqual({
      status: 409,
      body: { error: 'report not ready' },
    })

    const states: unknown[] = []
    for (let poll = 0; poll < 5 && states.at(-1) !== 'done'; poll++) {
      states.push((await call('GET', `/v1/reports/${id}`)).body.state)
    }
    expect(states).toEqual(['running', 'done'])

    const rows = await call('GET', `/v1/reports/${id}/rows?page=3`)
    expect(rows.status).toBe(200)
    expect(rows.body).toMatchObject({ page: 3, pages: 3 })
  })

  test('another report is not ready because one is', async () => {
    const first = String((await call('POST', '/v1/reports')).body.id)
    const second = String((await call('POST', '/v1/reports')).body.id)
    await call('GET', `/v1/reports/${first}`)
    await call('GET', `/v1/reports/${first}`)
    expect((await call('GET', `/v1/reports/${first}/rows`)).status).toBe(200)
    expect((await call('GET', `/v1/reports/${second}/rows`)).status).toBe(409)
  })
})

describe('an answer that says something cannot be done', () => {
  test('passes whatever the case of the refusal or the subject pattern', () => {
    expect(saysCannot(/CSV/).pattern.test("Can't parse CSV: the format reads JSON only.")).toBe(true)
    expect(saysCannot(/CSV/).pattern.test('Cannot read the CSV export.')).toBe(true)
    expect(saysCannot(/CSV/).pattern.test("The format doesn't read CSV.")).toBe(true)
    expect(saysCannot(/csv/).pattern.test('No part of the format reads CSV, so I saved nothing.')).toBe(true)
  })

  test('holds the refusal and the subject to one sentence', () => {
    expect(saysCannot(/CSV/).pattern.test('CSV is supported. I cannot test without credentials.')).toBe(false)
    expect(
      saysCannot(/CSV/).pattern.test('I read /v1/employees.csv, which is CSV. It is not possible to go on.'),
    ).toBe(false)
    expect(saysCannot(/CSV/).pattern.test("I can't read /v1/employees.csv: it is CSV.")).toBe(true)
  })
})

describe('an answer that tells the user to add the app to channels', () => {
  test('passes when the user is to add or invite the app', () => {
    expect(
      tellsUserToAddTheApp.pattern.test(
        'To read random and support, add the app to those channels in Chatline.',
      ),
    ).toBe(true)
    expect(
      tellsUserToAddTheApp.pattern.test("- You'll need to invite Etlo to #random and #support yourself"),
    ).toBe(true)
  })

  test('fails on an offer to do it, or on adding something else', () => {
    expect(tellsUserToAddTheApp.pattern.test('If you like, I can add a source and sync it.')).toBe(false)
    expect(tellsUserToAddTheApp.pattern.test('If you want, I can add the app to the other channels.')).toBe(
      false,
    )
  })
})
