const LOW_STOCK_PERCENT = 15;
const RECOVERY_PERCENT = 20;
const DEFAULT_TRAY_ID = 'tray-demo';
const MAX_DEMO_TRAYS = 10;
const WOKWI_TOPIC_PREFIX = 'rack30/wokwi/a6c13d8e/';

function demoTrayId(index) {
  return index === 1 ? DEFAULT_TRAY_ID : `tray-demo-${String(index).padStart(2, '0')}`;
}

function defaultDemoTrayConfig(index, baseConfig) {
  return {
    ...baseConfig,
    id: demoTrayId(index),
    name: index === 1 ? baseConfig.name : `Khay linh kiện M3 ${index}`,
    sku: index === 1 ? baseConfig.sku : `M3-WASHER-${String(index).padStart(2, '0')}`,
    configVersion: 1,
    active: index === 1,
    demoRackIndex: index,
  };
}

function updateTrayRuntimeForActivation(store, trayId) {
  const runtime = store.trays[trayId];
  if (!runtime) return;

  store.trays[trayId] = {
    ...runtime,
    online: false,
    health: 'offline',
    sensorValid: false,
    isLowStock: false,
    actuatorLed: 'off',
  };
}

function calculateInventory({
  grossWeightGrams,
  tareWeightGrams,
  itemMassGrams,
  maxCapacityUnits,
}) {
  const values = [
    grossWeightGrams,
    tareWeightGrams,
    itemMassGrams,
    maxCapacityUnits,
  ];

  if (!values.every(Number.isFinite)) {
    throw new TypeError('Inventory inputs must be finite numbers');
  }
  if (grossWeightGrams < 0 || tareWeightGrams < 0 || itemMassGrams <= 0
    || maxCapacityUnits <= 0 || !Number.isInteger(maxCapacityUnits)) {
    throw new RangeError('Weights must be non-negative and capacity must be a positive integer');
  }

  const netWeightGrams = Math.max(0, grossWeightGrams - tareWeightGrams);
  const quantity = Math.min(
    maxCapacityUnits,
    Math.round(netWeightGrams / itemMassGrams),
  );
  const stockPercent = Math.min(100, (quantity / maxCapacityUnits) * 100);

  return {
    netWeightGrams,
    quantity,
    stockPercent,
  };
}

function transitionStockAlert({
  stockPercent,
  isLowStock = false,
  episode = 0,
  lowThreshold = LOW_STOCK_PERCENT,
  recoveryThreshold = RECOVERY_PERCENT,
}) {
  if (![stockPercent, episode, lowThreshold, recoveryThreshold].every(Number.isFinite)) {
    throw new TypeError('Stock transition inputs must be finite numbers');
  }
  if (stockPercent < 0 || stockPercent > 100 || episode < 0 || !Number.isInteger(episode)
    || lowThreshold < 0 || lowThreshold >= 100 || recoveryThreshold > 100
    || recoveryThreshold <= lowThreshold) {
    throw new RangeError('Recovery threshold must be above low threshold and at most 100%');
  }

  if (!isLowStock && stockPercent < lowThreshold) {
    return {
      isLowStock: true,
      episode: episode + 1,
      event: 'low_stock',
    };
  }

  if (isLowStock && stockPercent >= recoveryThreshold) {
    return {
      isLowStock: false,
      episode,
      event: 'recovered',
    };
  }

  return {
    isLowStock,
    episode,
    event: null,
  };
}

function createInitialStore() {
  return {
    configs: {
      [DEFAULT_TRAY_ID]: {
        id: DEFAULT_TRAY_ID,
        name: 'Khay linh kiện M3',
        sku: 'M3-WASHER',
        itemMassGrams: 2.5,
        maxCapacityUnits: 200,
        tareWeightGrams: 350,
        lowThresholdPercent: LOW_STOCK_PERCENT,
        recoveryThresholdPercent: RECOVERY_PERCENT,
        configVersion: 1,
        active: true,
        demoRackIndex: 1,
      },
    },
    trays: {},
    orders: [],
    alerts: [],
    wokwi: { connected: false, lastSeenAt: null },
    nextAlertId: 1,
    demoTrayCount: 1,
  };
}

function ensureStore(store) {
  if (!store || !store.configs || !store.trays || !Array.isArray(store.orders)) {
    return createInitialStore();
  }
  if (!Number.isInteger(store.demoTrayCount)) store.demoTrayCount = 1;
  if (!store.wokwi) store.wokwi = { connected: false, lastSeenAt: null };
  return store;
}

function configureDemoRack(currentStore, requestedCount) {
  const store = ensureStore(currentStore);
  const trayCount = Number(requestedCount);
  if (!Number.isInteger(trayCount) || trayCount < 1 || trayCount > MAX_DEMO_TRAYS) {
    throw new RangeError(`trayCount must be an integer between 1 and ${MAX_DEMO_TRAYS}`);
  }

  const baseConfig = store.configs[DEFAULT_TRAY_ID];
  const configs = [];
  for (let index = 1; index <= MAX_DEMO_TRAYS; index += 1) {
    const id = demoTrayId(index);
    const config = store.configs[id] || defaultDemoTrayConfig(index, baseConfig);
    config.active = index <= trayCount;
    config.demoRackIndex = index;
    store.configs[id] = config;
    if (!config.active) updateTrayRuntimeForActivation(store, id);
    configs.push(config);
  }

  store.demoTrayCount = trayCount;
  return { store, trayCount, configs };
}

function appendAlert(store, trayId, type, message, timestamp) {
  const alert = {
    id: `alert-${store.nextAlertId++}`,
    trayId,
    type,
    message,
    createdAt: timestamp,
    acknowledged: false,
  };
  store.alerts.unshift(alert);
  store.alerts = store.alerts.slice(0, 100);
  return alert;
}

function processTelemetry(currentStore, topic, payload, timestamp = new Date().toISOString()) {
  const store = ensureStore(currentStore);
  const match = /^inventory\/([^/]+)\/telemetry$/.exec(topic || '');
  if (!match || !payload || typeof payload !== 'object') {
    return { store, stateMessage: null, alertMessage: null, restockMessage: null };
  }

  const trayId = match[1];
  const config = store.configs[trayId];
  if (config && config.active === false) {
    return { store, stateMessage: null, alertMessage: null, restockMessage: null };
  }
  const previous = store.trays[trayId] || {
    id: trayId,
    online: true,
    health: 'online',
    isLowStock: false,
    episode: 0,
  };
  const grossWeightGrams = Number(payload.grossWeightGrams);
  const sensorValid = payload.sensorValid !== false
    && Number.isFinite(grossWeightGrams)
    && (!config || (
      grossWeightGrams >= config.tareWeightGrams - Math.max(5, config.itemMassGrams)
      && grossWeightGrams <= config.tareWeightGrams + config.maxCapacityUnits * config.itemMassGrams * 1.1
    ));
  let alertMessage = null;
  let restockMessage = null;
  let restockStateMessage = null;
  let next = {
    ...previous,
    id: trayId,
    online: true,
    source: payload.source === 'wokwi' ? 'wokwi' : payload.source === 'simulation' ? 'simulation' : 'real',
    updatedAt: timestamp,
    sensorValid,
  };

  if (!sensorValid) {
    next.health = 'sensor_error';
    if (previous.health !== 'sensor_error') {
      const alert = appendAlert(store, trayId, 'sensor_error', 'Cảm biến cân lỗi hoặc dữ liệu không hợp lệ.', timestamp);
      alertMessage = { topic: `inventory/${trayId}/alert`, payload: alert };
    }
  } else if (config) {
    const inventory = calculateInventory({
      grossWeightGrams: Number(payload.grossWeightGrams),
      tareWeightGrams: config.tareWeightGrams,
      itemMassGrams: config.itemMassGrams,
      maxCapacityUnits: config.maxCapacityUnits,
    });
    const transition = transitionStockAlert({
      stockPercent: inventory.stockPercent,
      isLowStock: previous.isLowStock,
      episode: previous.episode,
      lowThreshold: config.lowThresholdPercent,
      recoveryThreshold: config.recoveryThresholdPercent,
    });
    next = {
      ...next,
      ...inventory,
      sku: config.sku,
      name: config.name,
      health: 'online',
      isLowStock: transition.isLowStock,
      episode: transition.episode,
      actuatorLed: transition.isLowStock ? 'blinking' : 'off',
    };

    if (transition.event === 'low_stock') {
      const alert = appendAlert(store, trayId, 'low_stock', `Tồn kho ${inventory.stockPercent.toFixed(1)}%, dưới ngưỡng ${config.lowThresholdPercent}%.`, timestamp);
      const orderId = `restock-${trayId}-${transition.episode}`;
      let order = store.orders.find((item) => item.id === orderId);
      if (!order) {
        order = {
          id: orderId,
          trayId,
          sku: config.sku,
          quantityToOrder: Math.max(0, config.maxCapacityUnits - inventory.quantity),
          status: 'pending',
          createdAt: timestamp,
        };
        store.orders.unshift(order);
        store.orders = store.orders.slice(0, 100);
      }
      alertMessage = { topic: `inventory/${trayId}/alert`, payload: alert };
      restockMessage = { topic: `inventory/${trayId}/restock`, payload: order };
      restockStateMessage = {
        topic: `inventory/${trayId}/restock/state`,
        payload: order,
        retain: true,
      };
    } else if (transition.event === 'recovered') {
      const alert = appendAlert(store, trayId, 'recovered', `Tồn kho đã phục hồi lên ${inventory.stockPercent.toFixed(1)}%.`, timestamp);
      alertMessage = { topic: `inventory/${trayId}/alert`, payload: alert };
    }
  } else {
    next.health = 'unconfigured';
  }

  store.trays[trayId] = next;
  return {
    store,
    stateMessage: {
      topic: `inventory/${trayId}/state`,
      payload: next,
      retain: true,
    },
    alertMessage,
    restockMessage,
    restockStateMessage,
  };
}

function processDeviceStatus(currentStore, topic, payload, timestamp = new Date().toISOString()) {
  const store = ensureStore(currentStore);
  const match = /^inventory\/([^/]+)\/status$/.exec(topic || '');
  if (!match || !payload || typeof payload.online !== 'boolean') {
    return { store, stateMessage: null, alertMessage: null };
  }

  const trayId = match[1];
  const previous = store.trays[trayId] || { id: trayId, online: true, isLowStock: false, episode: 0 };
  const next = {
    ...previous,
    online: payload.online,
    source: payload.source === 'wokwi' || payload.source === 'simulation'
      ? payload.source
      : previous.source,
    health: payload.online
      ? previous.sensorValid === false ? 'sensor_error' : previous.health === 'config_error' ? 'config_error' : 'online'
      : 'offline',
    updatedAt: timestamp,
  };
  let alertMessage = null;

  if (payload.online !== previous.online) {
    const type = payload.online ? 'device_online' : 'device_offline';
    const text = payload.online ? 'Thiết bị đã kết nối lại.' : 'Thiết bị đang ngoại tuyến.';
    const alert = appendAlert(store, trayId, type, text, timestamp);
    alertMessage = { topic: `inventory/${trayId}/alert`, payload: alert };
  }

  store.trays[trayId] = next;
  return {
    store,
    stateMessage: {
      topic: `inventory/${trayId}/state`,
      payload: next,
      retain: true,
    },
    alertMessage,
  };
}

function processConfigAck(currentStore, topic, payload, timestamp = new Date().toISOString()) {
  const store = ensureStore(currentStore);
  const match = /^inventory\/([^/]+)\/config\/ack$/.exec(topic || '');
  if (!match || !payload || typeof payload.applied !== 'boolean') {
    return { store, stateMessage: null, alertMessage: null };
  }

  const trayId = match[1];
  const previous = store.trays[trayId] || { id: trayId, online: false, isLowStock: false, episode: 0 };
  const next = {
    ...previous,
    health: payload.applied
      ? previous.sensorValid === false ? 'sensor_error' : previous.online ? 'online' : previous.health || 'awaiting_data'
      : 'config_error',
    lastConfigAck: {
      configVersion: payload.configVersion ?? null,
      applied: payload.applied,
      message: String(payload.message || ''),
      updatedAt: timestamp,
    },
  };
  let alertMessage = null;

  if (!payload.applied) {
    const alert = appendAlert(
      store,
      trayId,
      'config_error',
      `Thiết bị từ chối cấu hình: ${next.lastConfigAck.message || 'không rõ nguyên nhân'}.`,
      timestamp,
    );
    alertMessage = { topic: `inventory/${trayId}/alert`, payload: alert };
  }

  store.trays[trayId] = next;
  return {
    store,
    stateMessage: { topic: `inventory/${trayId}/state`, payload: next, retain: true },
    alertMessage,
  };
}

function createSimulationPayload(currentStore, input = {}) {
  const store = ensureStore(currentStore);
  const trayId = input.trayId || DEFAULT_TRAY_ID;
  const config = store.configs[trayId];
  if (!config || config.active === false) {
    throw new RangeError(`Unknown tray: ${trayId}`);
  }
  if (input.sensorValid === false) {
    return {
      trayId,
      telemetry: {
        source: 'simulation',
        sensorValid: false,
      },
      status: { online: input.online !== false, source: 'simulation' },
    };
  }

  const stockPercent = input.stockPercent === undefined ? 100 : Number(input.stockPercent);
  if (!Number.isFinite(stockPercent) || stockPercent < 0 || stockPercent > 100) {
    throw new RangeError('stockPercent must be between 0 and 100');
  }

  return {
    trayId,
    telemetry: {
      source: 'simulation',
      sensorValid: true,
      grossWeightGrams: config.tareWeightGrams
        + config.maxCapacityUnits * config.itemMassGrams * stockPercent / 100,
    },
    status: { online: input.online !== false, source: 'simulation' },
  };
}

function normalizeWokwiUplink(currentStore, topic, payload, timestamp = new Date().toISOString()) {
  const store = ensureStore(currentStore);
  if (!topic || !topic.startsWith(WOKWI_TOPIC_PREFIX)
    || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('Invalid Wokwi MQTT uplink');
  }

  const suffix = topic.slice(WOKWI_TOPIC_PREFIX.length);
  if (suffix === 'status') {
    if (typeof payload.online !== 'boolean') {
      throw new TypeError('Wokwi status must include a boolean online field');
    }
    store.wokwi = { connected: payload.online, lastSeenAt: timestamp };
    const messages = Object.values(store.configs)
      .filter((config) => config.active !== false)
      .map((config) => ({
        topic: `inventory/${config.id}/status`,
        payload: { ...payload, trayId: config.id, source: 'wokwi' },
        qos: 1,
        retain: true,
      }));
    return { store, messages };
  }

  if (!['telemetry', 'config/ack'].includes(suffix)) {
    throw new TypeError(`Unsupported Wokwi MQTT topic: ${topic}`);
  }
  const trayId = payload.trayId;
  const config = store.configs[trayId];
  if (!config || config.active === false) {
    throw new RangeError(`Unknown or inactive Wokwi tray: ${trayId}`);
  }

  const isTelemetry = suffix === 'telemetry';
  if (isTelemetry && typeof payload.sensorValid !== 'boolean') {
    throw new TypeError('Wokwi telemetry must include a boolean sensorValid field');
  }
  if (!isTelemetry && typeof payload.applied !== 'boolean') {
    throw new TypeError('Wokwi config acknowledgement must include a boolean applied field');
  }

  store.wokwi = { connected: true, lastSeenAt: timestamp };
  return {
    store,
    messages: [{
      topic: `inventory/${trayId}/${suffix}`,
      payload: { ...payload, source: 'wokwi' },
      qos: 1,
      retain: false,
    }],
  };
}

function updateTrayConfig(currentStore, trayId, input) {
  const store = ensureStore(currentStore);
  const demoIndex = Array.from({ length: MAX_DEMO_TRAYS }, (_, index) => index + 1)
    .find((index) => demoTrayId(index) === trayId);
  const previous = store.configs[trayId]
    || (demoIndex ? defaultDemoTrayConfig(demoIndex, store.configs[DEFAULT_TRAY_ID]) : { id: trayId });
  const config = {
    ...previous,
    ...input,
    id: trayId,
    active: input.active ?? previous.active ?? true,
    configVersion: (Number(previous.configVersion) || 0) + 1,
  };
  if (typeof config.active !== 'boolean') {
    throw new TypeError('active must be a boolean');
  }
  const numericFields = [
    'itemMassGrams',
    'maxCapacityUnits',
    'tareWeightGrams',
    'lowThresholdPercent',
    'recoveryThresholdPercent',
  ];
  for (const field of numericFields) {
    if (!Number.isFinite(Number(config[field]))) {
      throw new TypeError(`${field} must be a finite number`);
    }
    config[field] = Number(config[field]);
  }
  if (config.itemMassGrams <= 0 || config.maxCapacityUnits <= 0
    || !Number.isInteger(config.maxCapacityUnits) || config.tareWeightGrams < 0) {
    throw new RangeError('Item mass/capacity must be positive and tare weight cannot be negative');
  }
  if (config.lowThresholdPercent < 0
    || config.recoveryThresholdPercent <= config.lowThresholdPercent
    || config.recoveryThresholdPercent > 100) {
    throw new RangeError('Recovery threshold must be above low threshold and at most 100%');
  }
  if (!config.sku || !config.name) {
    throw new TypeError('Tray name and SKU are required');
  }
  store.configs[trayId] = config;
  if (previous.active !== config.active) updateTrayRuntimeForActivation(store, trayId);
  if (config.demoRackIndex || demoIndex) {
    store.demoTrayCount = Array.from({ length: MAX_DEMO_TRAYS }, (_, index) => (
      store.configs[demoTrayId(index + 1)]
    )).filter((item) => item && item.active).length;
  }
  return { store, config };
}

function updateOrderStatus(currentStore, orderId, status, timestamp = new Date().toISOString()) {
  const store = ensureStore(currentStore);
  const allowed = ['pending', 'acknowledged', 'fulfilled', 'cancelled'];
  if (!allowed.includes(status)) {
    throw new RangeError('Invalid restock order status');
  }
  const order = store.orders.find((item) => item.id === orderId);
  if (!order) {
    throw new RangeError(`Unknown restock order: ${orderId}`);
  }
  order.status = status;
  order.updatedAt = timestamp;
  return {
    store,
    order,
    stateMessage: {
      topic: `inventory/${order.trayId}/restock/state`,
      payload: order,
      retain: true,
    },
  };
}

module.exports = {
  DEFAULT_TRAY_ID,
  LOW_STOCK_PERCENT,
  RECOVERY_PERCENT,
  MAX_DEMO_TRAYS,
  createInitialStore,
  configureDemoRack,
  calculateInventory,
  transitionStockAlert,
  processTelemetry,
  processDeviceStatus,
  processConfigAck,
  createSimulationPayload,
  normalizeWokwiUplink,
  updateTrayConfig,
  updateOrderStatus,
};