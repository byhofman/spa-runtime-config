import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { untouchedSinceNavigation } from './untouchedSinceNavigation'
import type { AfterNavigationHook } from './watchForNewVersion'

let hook: AfterNavigationHook
let canReload: () => boolean
let field: HTMLInputElement

beforeEach(() => {
    field = document.body.appendChild(document.createElement('input'))
    canReload = untouchedSinceNavigation({ afterEach: (added) => { hook = added } })
})

afterEach(() => field.remove())

describe('untouchedSinceNavigation', () => {
    it.each(['input', 'change'])('says no after %s, until the next screen', (type) => {
        expect(canReload()).toBe(true)

        field.dispatchEvent(new Event(type))
        expect(canReload()).toBe(false)

        hook({ path: '/next' }, { path: '/form' })
        expect(canReload()).toBe(true)
    })

    it('keeps saying no while the form stays on screen', () => {
        field.dispatchEvent(new Event('input'))

        hook({ path: '/next' }, { path: '/form' }, new Error('aborted'))
        expect(canReload()).toBe(false)

        hook({ path: '/form' }, { path: '/form' })
        expect(canReload()).toBe(false)
    })
})
