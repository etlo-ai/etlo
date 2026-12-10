import { expect, test } from 'bun:test'
import { UTC, parseTimezone } from '@etlo/calendar'
import { projectTimezoneFor } from './machine-timezone.ts'

const zone = (name: string) => parseTimezone(name)!

test("a project gets the machine's timezone when it is a named region", () => {
  expect(projectTimezoneFor(() => 'Europe/Berlin')).toBe(zone('Europe/Berlin'))
  expect(projectTimezoneFor(() => 'UTC')).toBe(UTC)
})

test("a project gets today's name for a region the machine reports by an old one", () => {
  expect(projectTimezoneFor(() => 'Asia/Calcutta')).toBe(zone('Asia/Kolkata'))
  expect(projectTimezoneFor(() => 'Europe/Kiev')).toBe(zone('Europe/Kyiv'))
})

test("a project gets UTC when the machine's timezone can't be read or is not a named region", () => {
  const unreadable = () => {
    throw new Error('no timezone')
  }
  expect(projectTimezoneFor(unreadable)).toBe(UTC)
  for (const reported of ['', 'Nowhere/Land', 'Etc/UTC', 'Etc/GMT+5', 'EST', '+01:00']) {
    expect(projectTimezoneFor(() => reported)).toBe(UTC)
  }
})
