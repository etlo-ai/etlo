import { isLocalHost } from '@etlo/connector-sdk/tls-settings'
import { CONNECT_KEY, throughATunnel } from '@etlo/connector-sdk/tunnel-settings'
import type { ConfigField } from './setup-progress'

export type Choice = NonNullable<ConfigField['choices']>[number]

export type SettingOf = (key: string) => string

export function offeredChoices(field: Pick<ConfigField, 'choices'>, settingOf: SettingOf): Choice[] {
  return (field.choices ?? []).filter(
    (choice) =>
      !choice.localOnly ||
      isLocalHost(settingOf(choice.localOnly.hostKey)) ||
      throughATunnel({ [CONNECT_KEY]: settingOf(CONNECT_KEY) }),
  )
}

const localDefault = (choice: Choice, settingOf: SettingOf) =>
  choice.localOnly?.defaultForLocalHost === true && isLocalHost(settingOf(choice.localOnly.hostKey))

const typedChoice = (field: ConfigField, settingOf: SettingOf, offered: Choice[]) =>
  offered.find((choice) => choice.value === settingOf(field.key))

export function chosenChoice(field: ConfigField, settingOf: SettingOf): Choice | undefined {
  const offered = offeredChoices(field, settingOf)
  return typedChoice(field, settingOf, offered) ?? offered[0]
}

export function newSourceChoice(field: ConfigField, settingOf: SettingOf): Choice | undefined {
  const offered = offeredChoices(field, settingOf)
  return (
    typedChoice(field, settingOf, offered) ??
    offered.find((choice) => localDefault(choice, settingOf)) ??
    offered[0]
  )
}

export const choiceValue = (field: ConfigField, settingOf: SettingOf) =>
  chosenChoice(field, settingOf)?.value ?? ''
