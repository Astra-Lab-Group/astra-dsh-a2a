import { clientBundle } from '../tsdown.client.ts'

// clientBundle takes the package directory, not the package name — the name is read from
// package.json in that directory and stamped into the __ModuleLoader__.load handoff.
export default clientBundle(import.meta.dirname, ['lib/types/index.js'])
