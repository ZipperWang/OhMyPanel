import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import en from './en.json'
import zhCN from './zh-CN.json'
import type { BackendModule } from 'i18next'

const translations = import.meta.glob<Record<string, unknown>>(
  ['./*.json', '!./en.json', '!./zh-CN.json'], { import: 'default' },
)
const backend: BackendModule = {
  type: 'backend',
  init() {},
  read(language, _namespace, callback) {
    const load = translations['./' + language + '.json']
    if (!load) return callback(new Error('Unknown locale: ' + language), false)
    void load().then(messages => callback(null, messages), error => callback(error, false))
  },
}

i18n.use(backend).use(initReactI18next).init({
  resources: {
    en: { translation: en },
    'zh-CN': { translation: zhCN },
  },
  partialBundledLanguages: true,
  load: 'currentOnly',
  lng: 'zh-CN',
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
})

// ponytail：优先使用 SQLite 中保存的语言，首次运行时使用简体中文
invoke<string>('ui_state_get', { key: 'language' })
  .catch(() => '')
  .then(saved => {
    const lang = saved || 'zh-CN'
    i18n.changeLanguage(lang)
    if (!saved) invoke('ui_state_set', { key: 'language', value: lang }).catch(() => {})
  })

export default i18n
