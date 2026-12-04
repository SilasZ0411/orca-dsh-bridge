import { defineCheck } from 'orca/testing'

export default defineCheck({
  ready: {
    storage: {
      lastSmokeTest: {
        ok: true,
        checkedAt: 1700000000000,
        version: '1.42.0',
        profile: 'desktop',
        dshInstalled: true,
        modelCount: 2,
        message: 'ACP launcher v1.42.0 ready. Grok model discovery returned 2 models.'
      }
    }
  }
})
