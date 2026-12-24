import { SliderField } from "./controls";
import { t } from "../i18n";
import { MATERIALS, MATERIAL_DRIVERS, readMaterialConfig, type MaterialPreset } from "../materials";
import { metricDefinition } from "../telemetry";
import { readAnimationConfig } from "../themeDocument";

interface Props {
  preset: MaterialPreset;
  content: Record<string, unknown>;
  onPatchContent: (patch: Record<string, unknown>) => void;
}

/** Look, sliders and heat source of a material animation. */
export function MaterialControls({ preset, content, onPatchContent }: Props) {
  const { knobs, look, driver } = readMaterialConfig(preset, content);
  const { looks, knobs: sliders } = MATERIALS[preset];
  const { speed, audioSource, reaction, audioSensitivity } = readAnimationConfig(content);
  const source = audioSource === "system" ? "sound" : driver;
  return (
    <>
      <div className="looks" role="radiogroup" aria-label={t("Colors")}>
        {looks.map(({ name, swatch }, index) => (
          <button
            key={name}
            type="button"
            role="radio"
            aria-checked={look === index}
            aria-label={t(name)}
            title={t(name)}
            onClick={() => onPatchContent({ look: index })}
          >
            {swatch.map((color) => <i key={color} style={{ background: color }} />)}
          </button>
        ))}
      </div>
      {sliders.map((knob, index) => (
        <div key={knob.label} className="knob">
          <SliderField
            label={knob.label}
            value={knobs[index]}
            min={0}
            max={1}
            step={0.01}
            scale={100}
            unit="%"
            defaultValue={knob.value}
            onChange={(value) => onPatchContent({ knobs: knobs.map((held, i) => (i === index ? value : held)) })}
          />
          <div className="knob-ends" aria-hidden="true">
            <small>{t(knob.from)}</small>
            <small>{t(knob.to)}</small>
          </div>
        </div>
      ))}
      <SliderField
        label="Pace"
        value={speed}
        min={0.25}
        max={4}
        step={0.05}
        decimals={2}
        unit="×"
        defaultValue={1}
        onChange={(value) => onPatchContent({ speed: value })}
      />
      <label className="field">
        <span>{t("What heats it up")}</span>
        <select
          value={source}
          onChange={(event) => {
            const picked = event.currentTarget.value;
            onPatchContent(
              picked === "sound" ? { audioSource: "system", driver: "none" } : { audioSource: "none", driver: picked }
            );
          }}
        >
          <option value="none">{t("Nothing: steady")}</option>
          <option value="sound">{t("Sound of the computer")}</option>
          {MATERIAL_DRIVERS.filter((key) => key !== "none").map((key) => (
            <option key={key} value={key}>{t(metricDefinition(key).label)}</option>
          ))}
        </select>
      </label>
      {source.endsWith("_temp") && <p className="hint">{t("Calm at 35°, at full strength from 90°.")}</p>}
      {source === "sound" && (
        <>
          <div className="inline-row">
            {(["volume", "pulse"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className={`pill${reaction === kind ? " pill-on" : ""}`}
                onClick={() => onPatchContent({ reaction: kind })}
              >
                {t(kind === "volume" ? "Volume" : "Pulse")}
              </button>
            ))}
          </div>
          <SliderField
            label="Sensitivity"
            value={audioSensitivity}
            min={0.5}
            max={2}
            step={0.05}
            decimals={2}
            unit="×"
            defaultValue={1}
            onChange={(value) => onPatchContent({ audioSensitivity: value })}
          />
        </>
      )}
    </>
  );
}
