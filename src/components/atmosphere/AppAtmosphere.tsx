import { useAtmosphere } from '../../hooks/useAtmosphere.ts'
import { AtmosphereOverlay } from './AtmosphereOverlay.tsx'
import { CloudLayer } from './CloudLayer.tsx'
import { MoonScene } from './MoonScene.tsx'
import { SkyGradient } from './SkyGradient.tsx'
import { StarField } from './StarField.tsx'
import { SunScene } from './SunScene.tsx'

export function AppAtmosphere() {
  const { state } = useAtmosphere()
  const animated = !state.reducedMotion && state.quality !== 'static'

  return (
    <div className="atmosphere-root" aria-hidden="true">
      <SkyGradient />
      <StarField visibility={state.starsVisibility} quality={state.quality} animated={animated} />
      <CloudLayer visibility={state.cloudVisibility} quality={state.quality} animated={animated} />
      <SunScene
        visibility={state.sunVisibility}
        arcProgress={state.sunArcProgress}
        quality={state.quality}
        animated={animated}
      />
      <MoonScene
        visibility={state.moonVisibility}
        arcProgress={state.moonArcProgress}
        animated={animated}
        minimalNight={state.minimalNightMode}
      />
      <AtmosphereOverlay />
    </div>
  )
}
