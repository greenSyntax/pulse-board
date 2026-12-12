import { BarChart, LineChart } from "echarts/charts";
import { GridComponent, LegendComponent, TooltipComponent } from "echarts/components";
import * as echarts from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useRef, useState } from "react";

echarts.use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer]);

export interface Series {
  name: string;
  color: string; // CSS custom property name
  points: [string | number, number | null][];
}

interface Props {
  title: string;
  kind: "line" | "bar";
  series: Series[];
  format: (v: number) => string;
  formatTime: (iso: string) => string;
  max?: number;
  /** The selected range, so the axis never runs past it. */
  from: string;
  to: string;
  axisTime: (iso: string) => string;
  /** The x values are plain numbers (such as "day 7"), not times. */
  numeric?: boolean;
  /** Called with the time of the bar or point nearest a click. The selected one is marked. */
  onSelect?: (t: string) => void;
  selected?: string;
}

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function useColorScheme() {
  const query = "(prefers-color-scheme: dark)";
  const [dark, setDark] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const on = () => setDark(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return dark;
}

export function Chart({ title, kind, series, format, formatTime, max, from, to, axisTime, numeric, onSelect, selected }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const [asTable, setAsTable] = useState(false);
  const dark = useColorScheme();
  const pick = useRef(onSelect);
  pick.current = onSelect;
  const clickable = !!onSelect && !numeric;
  const empty = series.every((s) => s.points.length === 0);

  useEffect(() => {
    if (!el.current || asTable || empty) return;
    const chart = echarts.init(el.current);
    const text = { color: css("--muted"), fontSize: 12 };
    chart.setOption({
      animation: false,
      grid: { left: 8, right: 12, top: series.length > 1 ? 34 : 10, bottom: 4, containLabel: true },
      legend: series.length > 1 ? { type: "scroll", top: 0, left: 0, textStyle: text, itemWidth: 12, itemHeight: 8 } : undefined,
      tooltip: {
        trigger: "axis",
        backgroundColor: css("--surface"),
        borderColor: css("--grid"),
        textStyle: { color: css("--text"), fontSize: 12 },
        formatter: (items: any[]) =>
          [escape(formatTime(numeric ? String(items[0].value[0]) : new Date(items[0].value[0]).toISOString())),
            ...items.map((i) => `${i.marker} ${escape(i.seriesName)}: <b>${i.value[1] == null ? "–" : escape(format(i.value[1]))}</b>`),
          ].join("<br>"),
      },
      xAxis: {
        ...(numeric
          ? { type: "value", min: "dataMin", max: "dataMax", minInterval: 1, splitLine: { show: false } }
          : {
              type: "time",
              // Daily and longer buckets can start before the range; keep the first one visible.
              min: Math.min(Date.parse(from), ...series.flatMap((s) => s.points.map((p) => Date.parse(String(p[0]))))),
              max: Date.parse(to),
            }),
        axisLabel: { ...text, hideOverlap: true, formatter: (v: number) => axisTime(numeric ? String(v) : new Date(v).toISOString()) },
        axisLine: { lineStyle: { color: css("--axis") } },
      },
      yAxis: { type: "value", max, axisLabel: { ...text, formatter: (v: number) => format(v) }, splitLine: { lineStyle: { color: css("--grid") } } },
      series: series.map((s, index) => ({
        name: s.name,
        type: kind,
        data: s.points,
        color: css(s.color),
        ...(index === 0 && selected && clickable
          ? { markLine: { silent: true, symbol: "none", label: { show: false },
              lineStyle: { color: css("--accent"), width: 1.5, type: "dashed" }, data: [{ xAxis: Date.parse(selected) }] } }
          : {}),
        ...(kind === "bar"
          ? { stack: "total", barMaxWidth: 24, itemStyle: { borderColor: css("--surface"), borderWidth: 1 } }
          : { lineStyle: { width: 2 }, symbol: "circle", symbolSize: 8, showAllSymbol: true, showSymbol: s.points.filter((p) => p[1] != null).length < 3 }),
      })),
    });
    if (clickable) {
      // A click anywhere in a column picks that column, not only a hit on the bar itself.
      chart.getZr().on("click", (e: { offsetX: number; offsetY: number }) => {
        if (!chart.containPixel("grid", [e.offsetX, e.offsetY])) return;
        const x = (chart.convertFromPixel({ xAxisIndex: 0 }, [e.offsetX, e.offsetY]) as number[])[0];
        let best: string | undefined;
        let distance = Infinity;
        for (const t of new Set(series.flatMap((s) => s.points.map((p) => String(p[0]))))) {
          const d = Math.abs(Date.parse(t) - x);
          if (d < distance) { best = t; distance = d; }
        }
        if (best) pick.current?.(best);
      });
      chart.getZr().setCursorStyle("pointer");
    }
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(el.current);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [series, kind, format, formatTime, max, from, to, axisTime, numeric, asTable, empty, dark, selected, clickable]);

  const times = [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort((a, b) =>
    numeric ? Number(a) - Number(b) : String(b).localeCompare(String(a)),
  );
  const lookup = series.map((s) => new Map(s.points));

  return (
    <section className="card">
      <h2>
        {title}
        {!empty && <button onClick={() => setAsTable(!asTable)}>{asTable ? "Chart" : "Table"}</button>}
      </h2>
      {empty ? (
        <p className="empty">No data in this range.</p>
      ) : asTable ? (
        <div className="scroll chart">
          <table>
            <thead>
              <tr><th>{numeric ? "Day" : "Time"}</th>{series.map((s) => <th key={s.name}>{s.name}</th>)}</tr>
            </thead>
            <tbody>
              {times.map((t) => (
                <tr key={t}>
                  <td>{formatTime(String(t))}</td>
                  {lookup.map((m, i) => {
                    const v = m.get(t);
                    return <td key={series[i].name}>{v == null ? "–" : format(v)}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div ref={el} className="chart" role="img" aria-label={title} />
      )}
    </section>
  );
}
