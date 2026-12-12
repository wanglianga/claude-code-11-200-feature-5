import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { HEIGHT, WIDTH, type Edition, type Plate } from './geometry';
import {
  acceptOrder,
  boot,
  cancelOrder,
  delayPlate,
  display,
  releasePlate,
  station,
  turn,
} from './store';
import { plateLabel } from './station';
import './style.css';

const BEARINGS = [0, 12, 120, 350, 352, 354, 356, 358, 2, 4, 6, 8, 10];

const STATE_TEXT: Record<string, string> = {
  queued: '排队中',
  preparing: '制作中',
  delivering: '交付中',
  partial: '制作中',
  completed: '已完成',
  cancelled: '已取消',
};

export default function App() {
  const [edition, setEdition] = useState<Edition>('A');
  const [bearing, setBearing] = useState(0);
  const [label, setLabel] = useState('');
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    boot()
      .then(() => {
        if (!alive) return;
        setReady(true);
        turn('A', 0);
      })
      .catch((err) => {
        if (alive) setError(String(err));
      });
    return () => {
      alive = false;
    };
  }, []);

  const displayFrame = useSyncExternalStore(
    (listener) => display.subscribe(listener),
    () => display.snapshot(),
  );
  const stationSnap = useSyncExternalStore(
    (listener) => station.subscribe(listener),
    () => station.getSnapshot(),
  );

  const canvasRef = useCallback((canvas: HTMLCanvasElement | null) => {
    if (canvas) display.bind(canvas);
  }, []);

  const doTurn = (nextEdition: Edition, nextBearing: number) => {
    setEdition(nextEdition);
    setBearing(nextBearing);
    turn(nextEdition, nextBearing);
  };

  const doAccept = () => {
    acceptOrder(label.trim());
    setLabel('');
  };

  return (
    <main>
      <h1>天文馆分色制版台</h1>
      <p className="hint">
        在放映台上选定版次与朝向，按下“接单制版”即锁定当前已呈现的星图。每单双墨分版，
        两份成品均可下载后该单才完成；最多三单并行制作。
      </p>

      {error ? <p className="error">初始化失败：{error}</p> : null}

      <nav aria-label="放映台控制">
        <label>
          星表
          <select
            id="edition"
            value={edition}
            onChange={(event) => doTurn(event.target.value as Edition, bearing)}
            disabled={!ready}
          >
            <option value="A">A 版</option>
            <option value="B">B 版</option>
          </select>
        </label>
        <label>
          接缝朝向
          <select
            id="bearing"
            value={bearing}
            onChange={(event) => doTurn(edition, Number(event.target.value))}
            disabled={!ready}
          >
            {BEARINGS.map((value) => (
              <option key={value} value={value}>
                {value} 度
              </option>
            ))}
          </select>
        </label>
        <label>
          单名
          <input
            id="order-label"
            value={label}
            placeholder="甲/乙/丙"
            onChange={(event) => setLabel(event.target.value)}
            disabled={!ready}
          />
        </label>
        <button id="accept" type="button" onClick={doAccept} disabled={!ready}>
          接单制版
        </button>
      </nav>

      <p className="status">
        当前呈现：
        <output id="shown" data-ready={displayFrame.renderSeq > 0 ? String(displayFrame.renderSeq) : ''}>
          {`${displayFrame.edition} 版 / ${displayFrame.bearing} 度 · 呈现#${displayFrame.renderSeq}`}
        </output>
        ｜在制：<output id="active">{stationSnap.active}</output> / {stationSnap.maxConcurrent}
      </p>

      <div className="screens">
        <canvas id="sky" ref={canvasRef} width={WIDTH} height={HEIGHT} aria-label="放映星图" />
      </div>

      <section>
        <h2>
          接单列表
          <span className="ledger">
            额外像素缓冲：<output id="buffer-live">{stationSnap.buffer.live}</output> B
            ｜峰值：<output id="buffer-peak">{stationSnap.buffer.peak}</output> B / {stationSnap.buffer.budget} B
          </span>
        </h2>
        <table id="order-table">
          <thead>
            <tr>
              <th>单号</th>
              <th>单名</th>
              <th>状态</th>
              <th>锁定版次/朝向/呈现#</th>
              <th>青版</th>
              <th>橙版</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {stationSnap.orders.length === 0 ? (
              <tr>
                <td colSpan={7}>尚未接单</td>
              </tr>
            ) : (
              stationSnap.orders.map((order) => (
                <tr key={order.id} id={`order-${order.id}`} data-state={order.state}>
                  <td>{order.id}</td>
                  <td>{order.label || '—'}</td>
                  <td className="state-cell">
                    <span className={`state state-${order.state}`}>
                      {STATE_TEXT[order.state] ?? order.state}
                    </span>
                  </td>
                  <td>{`${order.edition} / ${order.bearing}° / #${order.renderSeq}`}</td>
                  {[0, 1].map((plate) => {
                    const slot = order.plates[plate];
                    return (
                      <td key={plate} className="plate-cell">
                        {slot.url ? (
                          <a
                            id={`${order.id}-plate-${plate}`}
                            className="download"
                            href={slot.url}
                            download={`${order.id}-${order.edition}-${order.bearing}-${plate}.png`}
                          >
                            下载{plateLabel(plate as Plate)}
                          </a>
                        ) : (
                          <span className="pending">
                            {order.state === 'cancelled'
                              ? '不可领取'
                              : order.plates[plate].png
                                ? '交付中'
                                : '制作中'}
                          </span>
                        )}
                      </td>
                    );
                  })}
                  <td className="ops">
                    <button
                      type="button"
                      className="cancel"
                      data-cancel={order.id}
                      onClick={() => cancelOrder(order.id)}
                      disabled={order.state === 'cancelled' || order.state === 'completed'}
                    >
                      取消
                    </button>
                    {[0, 1].map((plate) => (
                      <span key={plate} className="delay-ops">
                        <button
                          type="button"
                          data-delay={`${order.id}-${plate}`}
                          onClick={() => delayPlate(order.id, plate as Plate, 2500)}
                          disabled={order.state === 'cancelled' || order.state === 'completed'}
                        >
                          延{plateLabel(plate as Plate)}
                        </button>
                        <button
                          type="button"
                          data-release={`${order.id}-${plate}`}
                          onClick={() => releasePlate(order.id, plate as Plate)}
                          disabled={order.state === 'cancelled' || order.state === 'completed'}
                        >
                          放行{plateLabel(plate as Plate)}
                        </button>
                      </span>
                    ))}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section>
        <h2>响应与缓冲记录</h2>
        <p className="hint">
          转向/取消的响应耗时显示于下方日志；额外像素缓冲仅计索引图（1 字节/像素），
          编码成品 PNG 与唯一可见画布另计。
        </p>
        <table id="ledger-table">
          <thead>
            <tr>
              <th>时间 (ms)</th>
              <th>单号</th>
              <th>缓冲字节</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            {stationSnap.ledger.length === 0 ? (
              <tr>
                <td colSpan={4}>尚无记录</td>
              </tr>
            ) : (
              stationSnap.ledger.map((entry, index) => (
                <tr key={`${entry.at}-${index}`}>
                  <td>{entry.at.toFixed(1)}</td>
                  <td>{entry.orderId}</td>
                  <td>{entry.liveBytes}</td>
                  <td>{entry.note}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section>
        <h2>操作日志</h2>
        <pre id="op-log">{stationSnap.log.join('\n')}</pre>
      </section>
    </main>
  );
}
