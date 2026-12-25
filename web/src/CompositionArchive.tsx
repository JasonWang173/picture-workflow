import type { Account } from './authEvents'
import { SpaceStationPage } from './archive/SpaceStationPage'
import './styles/liquidGlass.css'

export function CompositionArchive(props: { account: Account; onClose: () => void }) {
  return <SpaceStationPage {...props} />
}

export default CompositionArchive
