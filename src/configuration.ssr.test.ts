// @vitest-environment node
import { expect, it } from 'vitest'
import { getConfigurationValue, loadConfiguration } from './configuration'

it('has no configuration on a server, only the defaults', async () => {
    await expect(getConfigurationValue('apiUrl')).rejects.toThrow('Key does not exist in AppConfiguration: apiUrl')
    expect(await loadConfiguration({ apiUrl: 'default' })).toEqual({ apiUrl: 'default' })
})
