const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createInitialStore,
  configureDemoRack,
  calculateInventory,
  createSimulationPayload,
  normalizeWokwiUplink,
  processDeviceStatus,
  processConfigAck,
  processTelemetry,
  transitionStockAlert,
  updateOrderStatus,
  updateTrayConfig,
} = require('../middleware/inventory');

test('calculates net weight, estimated units, and stock percentage', () => {
  assert.deepEqual(
    calculateInventory({
      grossWeightGrams: 1250,
      tareWeightGrams: 250,
      itemMassGrams: 10,
      maxCapacityUnits: 200,
    }),
    {
      netWeightGrams: 1000,
      quantity: 100,
      stockPercent: 50,
    },
  );
});

test('clamps empty and over-capacity measurements', () => {
  const empty = calculateInventory({
    grossWeightGrams: 100,
    tareWeightGrams: 150,
    itemMassGrams: 5,
    maxCapacityUnits: 10,
  });
  const full = calculateInventory({
    grossWeightGrams: 1000,
    tareWeightGrams: 0,
    itemMassGrams: 5,
    maxCapacityUnits: 10,
  });

  assert.deepEqual(empty, { netWeightGrams: 0, quantity: 0, stockPercent: 0 });
  assert.deepEqual(full, { netWeightGrams: 1000, quantity: 10, stockPercent: 100 });
});

test('rejects invalid calibration values', () => {
  assert.throws(
    () => calculateInventory({
      grossWeightGrams: 100,
      tareWeightGrams: 0,
      itemMassGrams: 0,
      maxCapacityUnits: 10,
    }),
    RangeError,
  );
  assert.throws(
    () => calculateInventory({
      grossWeightGrams: 100,
      tareWeightGrams: 0,
      itemMassGrams: 1,
      maxCapacityUnits: 10.5,
    }),
    RangeError,
  );
});

test('creates exactly one event per low-stock episode', () => {
  const first = transitionStockAlert({ stockPercent: 14.9 });
  const stillLow = transitionStockAlert({
    stockPercent: 12,
    isLowStock: first.isLowStock,
    episode: first.episode,
  });
  const recovered = transitionStockAlert({
    stockPercent: 20,
    isLowStock: stillLow.isLowStock,
    episode: stillLow.episode,
  });
  const secondEpisode = transitionStockAlert({
    stockPercent: 14,
    isLowStock: recovered.isLowStock,
    episode: recovered.episode,
  });

  assert.equal(first.event, 'low_stock');
  assert.equal(stillLow.event, null);
  assert.equal(recovered.event, 'recovered');
  assert.equal(secondEpisode.event, 'low_stock');
  assert.equal(secondEpisode.episode, 2);
});

test('does not alert at exactly 15% or re-arm below recovery threshold', () => {
  assert.equal(transitionStockAlert({ stockPercent: 15 }).event, null);
  assert.equal(
    transitionStockAlert({ stockPercent: 19, isLowStock: true, episode: 1 }).event,
    null,
  );
  assert.throws(() => transitionStockAlert({ stockPercent: 101 }), RangeError);
});

test('creates one persistent restock request on low stock and re-arms after recovery', () => {
  let store = createInitialStore();
  const low = createSimulationPayload(store, { stockPercent: 10 });
  let result = processTelemetry(store, `inventory/${low.trayId}/telemetry`, low.telemetry, 't1');
  store = result.store;
  assert.equal(result.alertMessage.payload.type, 'low_stock');
  assert.equal(result.restockMessage.payload.status, 'pending');
  assert.equal(result.restockStateMessage.retain, true);
  assert.equal(result.restockStateMessage.topic, 'inventory/tray-demo/restock/state');

  result = processTelemetry(store, `inventory/${low.trayId}/telemetry`, low.telemetry, 't2');
  store = result.store;
  assert.equal(result.alertMessage, null);
  assert.equal(result.restockMessage, null);
  assert.equal(store.orders.length, 1);

  const full = createSimulationPayload(store, { stockPercent: 25 });
  result = processTelemetry(store, `inventory/${full.trayId}/telemetry`, full.telemetry, 't3');
  store = result.store;
  assert.equal(result.alertMessage.payload.type, 'recovered');

  result = processTelemetry(store, `inventory/${low.trayId}/telemetry`, low.telemetry, 't4');
  assert.equal(result.restockMessage.payload.id, 'restock-tray-demo-2');
});

test('reports sensor failures and offline/recovery transitions once', () => {
  let store = createInitialStore();
  const invalid = createSimulationPayload(store, { sensorValid: false });
  let result = processTelemetry(store, `inventory/${invalid.trayId}/telemetry`, invalid.telemetry, 't1');
  store = result.store;
  assert.equal(result.alertMessage.payload.type, 'sensor_error');

  result = processTelemetry(store, `inventory/${invalid.trayId}/telemetry`, invalid.telemetry, 't2');
  store = result.store;
  assert.equal(result.alertMessage, null);

  result = processDeviceStatus(store, `inventory/${invalid.trayId}/status`, { online: false }, 't3');
  store = result.store;
  assert.equal(result.alertMessage.payload.type, 'device_offline');
  result = processDeviceStatus(store, `inventory/${invalid.trayId}/status`, { online: true }, 't4');
  assert.equal(result.alertMessage.payload.type, 'device_online');
  assert.equal(result.store.trays[invalid.trayId].health, 'sensor_error');

  const validTelemetry = createSimulationPayload(result.store, { stockPercent: 60 });
  result = processTelemetry(result.store, `inventory/${validTelemetry.trayId}/telemetry`, validTelemetry.telemetry, 't5');
  assert.equal(result.store.trays[validTelemetry.trayId].health, 'online');
});

test('validates tray configuration and restock lifecycle', () => {
  let store = createInitialStore();
  const updated = updateTrayConfig(store, 'tray-demo', { name: 'Khớp M4', sku: 'M4-NUT' });
  store = updated.store;
  assert.equal(updated.config.sku, 'M4-NUT');
  assert.throws(
    () => updateTrayConfig(store, 'tray-demo', { itemMassGrams: 0 }),
    RangeError,
  );

  const low = createSimulationPayload(store, { stockPercent: 5 });
  const telemetry = processTelemetry(store, `inventory/${low.trayId}/telemetry`, low.telemetry, 't1');
  const result = updateOrderStatus(telemetry.store, 'restock-tray-demo-1', 'acknowledged', 't2');
  assert.equal(result.order.status, 'acknowledged');
  assert.equal(result.stateMessage.topic, 'inventory/tray-demo/restock/state');
  assert.equal(result.stateMessage.retain, true);
});

test('configures up to ten active demo trays and disables trays outside the selected count', () => {
  let store = createInitialStore();
  let result = configureDemoRack(store, 10);
  store = result.store;

  assert.equal(result.trayCount, 10);
  assert.equal(result.configs.length, 10);
  assert.equal(result.configs[0].id, 'tray-demo');
  assert.equal(result.configs[9].id, 'tray-demo-10');
  assert.equal(result.configs.every((config) => config.active), true);

  result = configureDemoRack(store, 3);
  assert.equal(result.configs.filter((config) => config.active).length, 3);
  assert.equal(result.configs[3].active, false);
  assert.throws(() => createSimulationPayload(store, { trayId: 'tray-demo-04' }), RangeError);
  assert.throws(() => configureDemoRack(store, 11), RangeError);
  assert.throws(() => configureDemoRack(store, 0), RangeError);
});

test('activates and deactivates demo trays independently', () => {
  let store = createInitialStore();
  let result = updateTrayConfig(store, 'tray-demo-02', { active: true });
  store = result.store;
  assert.equal(result.config.name, 'Khay linh kiện M3 2');
  assert.equal(result.config.maxCapacityUnits, 200);

  const low = createSimulationPayload(store, { trayId: 'tray-demo-02', stockPercent: 10 });
  store = processTelemetry(
    store,
    `inventory/${low.trayId}/telemetry`,
    low.telemetry,
    'tray-2-low',
  ).store;
  assert.equal(store.trays['tray-demo-02'].isLowStock, true);

  result = updateTrayConfig(store, 'tray-demo-02', { active: false });
  store = result.store;
  assert.equal(result.config.active, false);
  assert.equal(store.trays['tray-demo-02'].isLowStock, false);
  assert.equal(store.trays['tray-demo-02'].actuatorLed, 'off');
  assert.equal(store.trays['tray-demo-02'].stockPercent, 10);

  result = updateTrayConfig(store, 'tray-demo-03', { active: true });
  store = result.store;
  assert.equal(store.configs['tray-demo'].active, true);
  assert.equal(store.configs['tray-demo-02'].active, false);
  assert.equal(store.configs['tray-demo-03'].active, true);
  assert.equal(store.demoTrayCount, 2);
  assert.throws(
    () => createSimulationPayload(store, { trayId: 'tray-demo-02' }),
    RangeError,
  );
  assert.throws(
    () => updateTrayConfig(store, 'tray-demo-03', { active: 'false' }),
    TypeError,
  );
});

test('processes telemetry and low-stock alerts independently for each active tray', () => {
  const { store } = configureDemoRack(createInitialStore(), 2);
  const low = createSimulationPayload(store, { trayId: 'tray-demo-02', stockPercent: 10 });
  const result = processTelemetry(
    store,
    `inventory/${low.trayId}/telemetry`,
    low.telemetry,
    'tray-2-low',
  );

  assert.equal(result.store.trays['tray-demo-02'].quantity, 20);
  assert.equal(result.store.trays['tray-demo-02'].isLowStock, true);
  assert.equal(result.alertMessage.payload.trayId, 'tray-demo-02');
  assert.equal(result.store.trays['tray-demo'], undefined);
  const inactive = processTelemetry(
    result.store,
    'inventory/tray-demo-03/telemetry',
    low.telemetry,
  );
  assert.equal(inactive.stateMessage, null);
  assert.equal(inactive.store.trays['tray-demo-03'], undefined);
});

test('reports out-of-range measurements and rejected configuration acknowledgements', () => {
  let store = createInitialStore();
  let result = processTelemetry(store, 'inventory/tray-demo/telemetry', {
    source: 'simulation',
    grossWeightGrams: 9000,
  }, 't1');
  store = result.store;
  assert.equal(result.alertMessage.payload.type, 'sensor_error');

  result = processConfigAck(store, 'inventory/tray-demo/config/ack', {
    configVersion: 4,
    applied: false,
    message: 'invalid item mass',
  }, 't2');
  assert.equal(result.store.trays['tray-demo'].lastConfigAck.configVersion, 4);
  assert.equal(result.alertMessage.payload.type, 'config_error');
  assert.equal(result.store.trays['tray-demo'].health, 'config_error');

  result = processConfigAck(result.store, 'inventory/tray-demo/config/ack', {
    configVersion: 5,
    applied: true,
  }, 't3');
  assert.equal(result.alertMessage, null);
  assert.equal(result.store.trays['tray-demo'].lastConfigAck.applied, true);
  assert.equal(result.store.trays['tray-demo'].health, 'sensor_error');
});

test('normalizes Wokwi telemetry and fans device status out to active trays', () => {
  let store = configureDemoRack(createInitialStore(), 3).store;
  let result = normalizeWokwiUplink(store, 'rack30/wokwi/a6c13d8e/telemetry', {
    trayId: 'tray-demo-02',
    sensorValid: true,
    grossWeightGrams: 600,
  }, 't1');
  assert.equal(result.messages[0].topic, 'inventory/tray-demo-02/telemetry');
  assert.equal(result.messages[0].payload.source, 'wokwi');
  assert.equal(result.store.wokwi.connected, true);

  const telemetry = processTelemetry(result.store, result.messages[0].topic, result.messages[0].payload, 't1');
  assert.equal(telemetry.store.trays['tray-demo-02'].source, 'wokwi');

  result = normalizeWokwiUplink(telemetry.store, 'rack30/wokwi/a6c13d8e/status', {
    online: false,
    activeTrayCount: 3,
  }, 't2');
  assert.equal(result.messages.length, 3);
  assert.equal(result.messages[1].payload.source, 'wokwi');
  assert.equal(result.store.wokwi.connected, false);
  assert.equal(result.store.wokwi.lastSeenAt, 't2');
});

test('rejects Wokwi uplinks for inactive trays and invalid status payloads', () => {
  const store = configureDemoRack(createInitialStore(), 2).store;
  assert.throws(() => normalizeWokwiUplink(store, 'rack30/wokwi/a6c13d8e/telemetry', {
    trayId: 'tray-demo-03',
    sensorValid: true,
    grossWeightGrams: 500,
  }), /Unknown or inactive Wokwi tray/);
  assert.throws(() => normalizeWokwiUplink(store, 'rack30/wokwi/a6c13d8e/status', {
    online: 'yes',
  }), /boolean online field/);
});