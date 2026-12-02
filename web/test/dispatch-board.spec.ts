import { describe, expect, it } from 'vitest'
import { roleHomePath, roleLabel } from '../shared/utils/domain'
import { composeDispatchTaskText } from '../shared/utils/dispatch-compose'

describe('role routing', () => {
  it('sends dispatchers to the map board', () => {
    expect(roleHomePath('ADMIN')).toBe('/admin')
    expect(roleHomePath('DRIVER')).toBe('/')
    expect(roleLabel('ADMIN')).toBe('Dispatcher')
    expect(roleLabel('DRIVER')).toBe('Driver')
  })
})

describe('composeDispatchTaskText', () => {
  it('builds a pickup line from the container pool', () => {
    expect(composeDispatchTaskText({
      kind: 'PICKUP',
      containerNumber: 'BSIU3405210',
      locationName: 'NJ Yard',
    })).toBe('Pickup BSIU340521-0\nNJ Yard')
  })

  it('appends optional notes', () => {
    expect(composeDispatchTaskText({
      kind: 'EMPTY',
      containerNumber: 'KOSU4953380',
      locationName: 'North Bergen',
      notes: 'Need chassis',
    })).toBe('Empty KOSU495338-0\nNorth Bergen\nNeed chassis')
  })
})
