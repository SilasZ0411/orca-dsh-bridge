import { defineCheck } from 'orca/testing'

export default defineCheck({
  ready: {
    storage: {
      lastSmokeTest: {
        ok: true,
        checkedAt: 1700000000000,
        version: '1.42.0',
        profile: 'desktop',
        message: 'ACP launcher v1.42.0 ready with DSH profile "desktop".'
      }
    }
  }
})
