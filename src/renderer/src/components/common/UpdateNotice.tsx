import { useEffect, useState } from 'react'
import { ipc } from '../../services/ipcClient'
import { errorMessage } from '../../services/errors'
import { useLaunch } from '../../contexts/LaunchContext'
import { useStatus } from '../../contexts/StatusContext'
import type { UpdateStatus } from '../../../../shared/ipcContract'

const NO_DRAG = '[-webkit-app-region:no-drag]'

/**
 * The launcher's own update, in the title bar: the download's progress while it runs, then a
 * button to restart into the new version. Not pressing it is fine too: the update installs the
 * next time the launcher closes.
 */
export default function UpdateNotice() {
  const [status, setStatus] = useState<UpdateStatus>({ state: 'idle' })
  const { launchState } = useLaunch()
  const { showStatus } = useStatus()

  // The update runs in main and moves on its own: an IPC subscription, plus a read for a
  // renderer that reloads after the download has finished.
  useEffect(() => {
    let ignore = false
    const unsubscribe = ipc.update.onStatusChanged((value) => setStatus(value))

    ipc.update.getStatus()
      .then(value => { if (!ignore) setStatus(value) })
      .catch(err => {
        // The next change event brings it anyway, and the update installs on quit regardless.
        console.error('Failed to read the update status:', err)
      })

    return () => {
      ignore = true
      unsubscribe()
    }
  }, [])

  if (status.state === 'idle') return null

  if (status.state === 'downloading') {
    return (
      <span className="flex items-center pr-3 text-[11px] text-white/40">
        Descargando actualizacion {status.percent}%
      </span>
    )
  }

  // Main refuses too; this only saves the player a click that would fail.
  const preparing = launchState === 'preparing'

  const install = async () => {
    try {
      await ipc.update.install()
    } catch (err) {
      showStatus(errorMessage(err, 'No se ha podido instalar la actualizacion.'))
    }
  }

  return (
    <button
      onClick={install}
      disabled={preparing}
      title={preparing ? 'Disponible cuando termine de prepararse el juego' : 'Reinicia el launcher con la nueva version'}
      className={`${NO_DRAG} my-1 mr-2 px-3 rounded text-[11px] font-bold bg-accent-green/15 text-accent-green border border-accent-green/30 cursor-pointer transition-colors duration-150 hover:bg-accent-green/25 disabled:opacity-40 disabled:cursor-not-allowed`}
    >
      Actualizar a v{status.version}
    </button>
  )
}
