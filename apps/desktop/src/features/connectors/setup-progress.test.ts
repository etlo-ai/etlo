import { expect, test } from 'bun:test'
import {
  doneSteps,
  fieldsOutsideSteps,
  linkHost,
  pageDone,
  pageTitle,
  setupPages,
  type ConfigField,
  type Setup,
} from './setup-progress'

const setup: Setup = {
  steps: [
    { title: 'Create a token', url: 'https://www.example.com/settings/tokens' },
    { title: 'Grant read access', permissions: ['Issues: read'] },
    { title: 'Paste the token', fields: ['token'] },
    { title: 'Choose repositories', fields: ['repositories', 'branch'] },
  ],
  notes: [],
}

const field = (key: string): ConfigField => ({
  key,
  label: key,
  type: 'string',
})

test('a step with inputs is done once each holds a value', () => {
  const filled = (values: string[]) => (key: string) => values.includes(key)
  expect(doneSteps(setup.steps, filled([]))).toEqual([false, false, false, false])
  expect(doneSteps(setup.steps, filled(['repositories']))).toEqual([false, false, false, false])
  expect(doneSteps(setup.steps, filled(['repositories', 'branch']))).toEqual([false, false, false, true])
})

test('a step without inputs, which can’t be seen happening, is done once the step after it is: the user got past it', () => {
  expect(doneSteps(setup.steps, (key) => key === 'token')).toEqual([true, true, true, false])
})

test('settings no step shows are listed after the steps, in their order', () => {
  const fields = [
    field('start_date'),
    field('token'),
    field('repositories'),
    field('branch'),
    field('region'),
  ]
  expect(fieldsOutsideSteps(setup, fields).map((f) => f.key)).toEqual(['start_date', 'region'])
  expect(fieldsOutsideSteps(null, fields)).toEqual(fields)
})

test("a step's link names the host it opens, so the user sees where it goes before clicking", () => {
  expect(linkHost('https://www.example.com/settings/tokens')).toBe('example.com')
  expect(linkHost('https://linear.app/settings/account/security')).toBe('linear.app')
})

test('the pages are one per step, with the inputs it names, then the finish page with the rest', () => {
  const fields = [field('token'), field('repositories'), field('region')]
  const pages = setupPages({ ...setup, intro: 'A token.', notes: ['Admins may need to approve it.'] }, fields)
  expect(pages.map(pageTitle)).toEqual([
    'Create a token',
    'Grant read access',
    'Paste the token',
    'Choose repositories',
    'Name and refresh',
  ])
  expect(pages.map((page) => page.fields.map((f) => f.key))).toEqual([
    [],
    [],
    ['token'],
    ['repositories'],
    ['region'],
  ])
})

test('the intro opens the first step only, and the notes show on every step, for the user to see which one they bear on', () => {
  const fields = [field('token'), field('repositories'), field('region')]
  const pages = setupPages({ ...setup, intro: 'A token.', notes: ['Admins may need to approve it.'] }, fields)
  expect(pages.map((page) => (page.kind === 'step' ? page.intro : undefined))).toEqual([
    'A token.',
    undefined,
    undefined,
    undefined,
    undefined,
  ])
  expect(pages.every((page) => page.kind !== 'step' || page.notes.length === 1)).toBe(true)
})

test('a connector without setup steps is the finish page alone', () => {
  const fields = [field('path')]
  expect(setupPages(null, fields)).toEqual([{ kind: 'finish', fields }])
})

test('a page can be left once its required settings are done', () => {
  const token = { ...field('token'), required: true }
  const pages = setupPages(setup, [token, field('repositories'), field('branch')])
  const done = (keys: string[]) => (key: string) => keys.includes(key)
  const [open, grant, paste, choose] = pages
  expect(pageDone(open!, done([]))).toBe(true)
  expect(pageDone(grant!, done([]))).toBe(true)
  expect(pageDone(paste!, done([]))).toBe(false)
  expect(pageDone(paste!, done(['token']))).toBe(true)
  expect(pageDone(choose!, done([]))).toBe(true)
})
