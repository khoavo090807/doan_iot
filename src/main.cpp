#include <Arduino.h>
#include <ArduinoJson.h>
#include <HX711.h>
#include <PubSubClient.h>
#include <U8g2lib.h>
#include <WiFi.h>
#include <Wire.h>
#include <time.h>
#ifdef WOKWI_SIMULATION
#include <Adafruit_NeoPixel.h>
#endif

#if !defined(WOKWI_SIMULATION) && __has_include("secrets.h")
#include "secrets.h"
#endif

#ifndef WIFI_SSID
#ifdef WOKWI_SIMULATION
#define WIFI_SSID "Wokwi-GUEST"
#else
#define WIFI_SSID ""
#endif
#endif
#ifndef WIFI_PASSWORD
#define WIFI_PASSWORD ""
#endif
#ifndef MQTT_HOST
#ifdef WOKWI_SIMULATION
#define MQTT_HOST "broker.hivemq.com"
#else
#define MQTT_HOST "192.168.1.10"
#endif
#endif
#ifndef MQTT_PORT
#define MQTT_PORT 1883
#endif
#ifndef MQTT_USERNAME
#define MQTT_USERNAME ""
#endif
#ifndef MQTT_PASSWORD
#define MQTT_PASSWORD ""
#endif
#ifndef INVENTORY_DEVICE_ID
#define INVENTORY_DEVICE_ID "tray-demo"
#endif
#ifndef HX711_DOUT_PIN
#define HX711_DOUT_PIN 16
#endif
#ifndef HX711_SCK_PIN
#define HX711_SCK_PIN 17
#endif
#ifndef OLED_SDA_PIN
#ifdef WOKWI_SIMULATION
#define OLED_SDA_PIN 27
#else
#define OLED_SDA_PIN 21
#endif
#endif
#ifndef OLED_SCL_PIN
#ifdef WOKWI_SIMULATION
#define OLED_SCL_PIN 33
#else
#define OLED_SCL_PIN 22
#endif
#endif
#ifndef ALERT_LED_PIN
#define ALERT_LED_PIN 25
#endif
#ifndef ALERT_BUZZER_PIN
#define ALERT_BUZZER_PIN 26
#endif
#ifndef HX711_CALIBRATION_FACTOR
#ifdef WOKWI_SIMULATION
#define HX711_CALIBRATION_FACTOR 0.42f
#else
#define HX711_CALIBRATION_FACTOR 1.0f
#endif
#endif

namespace {
constexpr uint32_t kTelemetryIntervalMs = 2000;
constexpr uint32_t kDisplayIntervalMs = 500;
constexpr uint32_t kDisplayPageIntervalMs = 2500;
constexpr uint32_t kReconnectIntervalMs = 5000;
constexpr uint32_t kWifiRetryIntervalMs = 10000;
constexpr uint32_t kBuzzerBeepDurationMs = 200;
constexpr uint32_t kBuzzerPauseDurationMs = 800;
constexpr unsigned int kBuzzerFrequencyHz = 2000;
constexpr char kSchemaVersion[] = "1";
#ifdef WOKWI_SIMULATION
constexpr char kWokwiTopicPrefix[] = "rack30/wokwi/a6c13d8e/";
constexpr char kWokwiLoadTopic[] = "rack30/wokwi/a6c13d8e/load";
constexpr size_t kMaxTrayCount = 10;
constexpr uint8_t kHx711DoutPins[kMaxTrayCount] = {16, 17, 18, 19, 23, 32, 39, 34, 35, 36};
constexpr uint8_t kHx711SckPins[kMaxTrayCount] = {0, 2, 4, 5, 12, 13, 14, 15, 21, 22};
#else
constexpr size_t kMaxTrayCount = 1;
constexpr uint8_t kHx711DoutPins[kMaxTrayCount] = {HX711_DOUT_PIN};
constexpr uint8_t kHx711SckPins[kMaxTrayCount] = {HX711_SCK_PIN};
#endif

struct TrayConfig {
  String id = INVENTORY_DEVICE_ID;
  String name = "Khay linh kien M3";
  String sku = "M3-WASHER";
  float itemMassGrams = 2.5f;
  float tareWeightGrams = 350.0f;
  uint32_t maxCapacityUnits = 200;
  float lowThresholdPercent = 15.0f;
  float recoveryThresholdPercent = 20.0f;
  uint32_t version = 1;
  bool active = true;
};

struct TrayRuntime {
  HX711 loadCell;
  TrayConfig config;
  String lastSensorError;
  float netWeightGrams = 0.0f;
  float stockPercent = 0.0f;
  int32_t estimatedQuantity = 0;
  bool sensorValid = false;
  bool lowStockLatched = false;
#ifdef WOKWI_SIMULATION
  bool simulatedLoadReceived = false;
  bool simulatedSensorValid = true;
  float simulatedGrossWeightGrams = 0.0f;
#endif
};

TrayRuntime trays[kMaxTrayCount];
WiFiClient wifiClient;
PubSubClient mqttClient(wifiClient);
U8G2_SSD1306_128X64_NONAME_F_HW_I2C display(U8G2_R0, U8X8_PIN_NONE);
#ifdef WOKWI_SIMULATION
Adafruit_NeoPixel trayIndicators(kMaxTrayCount, ALERT_LED_PIN, NEO_GRB + NEO_KHZ800);
#endif

String telemetryTopic;
String statusTopic;
String configTopic;
String configAckTopic;
char serialCommandBuffer[80] = {};
size_t serialCommandLength = 0;
size_t activeTrayCount = 1;
size_t displayPage = 0;
bool buzzerAlarmWasActive = false;
bool buzzerOn = false;
bool mqttWasConnected = false;
uint32_t lastSampleAt = 0;
uint32_t lastDisplayAt = 0;
uint32_t lastDisplayPageAt = 0;
uint32_t lastMqttAttemptAt = 0;
uint32_t lastWifiAttemptAt = 0;
uint32_t lastWifiLogAt = 0;
uint32_t lastBuzzerToggleAt = 0;

String topicFor(const char* suffix) {
#ifdef WOKWI_SIMULATION
  return String(kWokwiTopicPrefix) + suffix;
#else
  return String("inventory/") + INVENTORY_DEVICE_ID + "/" + suffix;
#endif
}

String trayIdForIndex(size_t index) {
  if (index == 0) {
    return String(INVENTORY_DEVICE_ID);
  }
  char id[20];
  snprintf(id, sizeof(id), "tray-demo-%02u", static_cast<unsigned int>(index + 1));
  return String(id);
}

int findTrayIndex(const String& id) {
  for (size_t index = 0; index < kMaxTrayCount; index += 1) {
    if (trays[index].config.id == id) {
      return static_cast<int>(index);
    }
  }
  return -1;
}

size_t activeTrayIndexAt(size_t activePosition) {
  size_t position = 0;
  for (size_t index = 0; index < kMaxTrayCount; index += 1) {
    if (!trays[index].config.active) continue;
    if (position == activePosition) return index;
    position += 1;
  }
  return kMaxTrayCount;
}

void refreshActiveTrayCount() {
  activeTrayCount = 0;
  for (size_t index = 0; index < kMaxTrayCount; index += 1) {
    if (trays[index].config.active) activeTrayCount += 1;
  }
}

bool anyLowStock() {
  for (size_t index = 0; index < kMaxTrayCount; index += 1) {
    if (trays[index].config.active && trays[index].lowStockLatched) {
      return true;
    }
  }
  return false;
}

void drawDisplay() {
  display.clearBuffer();
  display.setFont(u8g2_font_6x12_tf);
  if (displayPage >= activeTrayCount) {
    int32_t totalUnits = 0;
    uint32_t totalCapacity = 0;
    uint8_t lowCount = 0;
    for (size_t index = 0; index < kMaxTrayCount; index += 1) {
      if (!trays[index].config.active) continue;
      totalUnits += trays[index].estimatedQuantity;
      totalCapacity += trays[index].config.maxCapacityUnits;
      if (trays[index].lowStockLatched) lowCount += 1;
    }
    char title[32];
    snprintf(title, sizeof(title), "TONG QUAN %u KHAY", static_cast<unsigned int>(activeTrayCount));
    display.drawStr(0, 11, title);
    display.drawHLine(0, 15, 128);
    display.setFont(u8g2_font_7x14B_tf);
    char totalLine[32];
    snprintf(totalLine, sizeof(totalLine), "%ld / %lu chiec",
             static_cast<long>(totalUnits), static_cast<unsigned long>(totalCapacity));
    display.drawStr(0, 35, totalLine);
    display.setFont(u8g2_font_6x12_tf);
    char alertLine[32];
    snprintf(alertLine, sizeof(alertLine), "Khay can nap: %u", static_cast<unsigned int>(lowCount));
    display.drawStr(0, 51, alertLine);
    display.drawStr(0, 63, lowCount > 0 ? "CAN KIEM TRA TON" : "Trang thai: binh thuong");
  } else {
    const size_t trayIndex = activeTrayIndexAt(displayPage);
    if (trayIndex >= kMaxTrayCount) return;
    const TrayRuntime& tray = trays[trayIndex];
    char title[32];
    snprintf(title, sizeof(title), "KHAY %02u/%02u %s",
             static_cast<unsigned int>(trayIndex + 1),
             static_cast<unsigned int>(activeTrayCount),
             tray.config.name.c_str());
    display.drawStr(0, 11, title);
    display.drawHLine(0, 15, 128);

    if (!tray.sensorValid) {
      display.setFont(u8g2_font_7x14B_tf);
      display.drawStr(0, 36, "LOI CAM BIEN");
      display.setFont(u8g2_font_6x12_tf);
      display.drawStr(0, 54, tray.lastSensorError.c_str());
    } else {
      char quantityLine[32];
      snprintf(quantityLine, sizeof(quantityLine), "%ld / %lu chiec",
               static_cast<long>(tray.estimatedQuantity),
               static_cast<unsigned long>(tray.config.maxCapacityUnits));
      display.setFont(u8g2_font_7x14B_tf);
      display.drawStr(0, 34, quantityLine);

      char stockLine[32];
      snprintf(stockLine, sizeof(stockLine), "Ton kho: %.1f%%", tray.stockPercent);
      display.setFont(u8g2_font_6x12_tf);
      display.drawStr(0, 49, stockLine);
      display.drawStr(0, 63, tray.lowStockLatched ? "CAN NHAP HANG" : "Trang thai: binh thuong");
    }
  }

  display.sendBuffer();
}

void updateBuzzer(uint32_t now, bool alarmActive) {
  if (!alarmActive) {
    if (buzzerOn) {
      noTone(ALERT_BUZZER_PIN);
      buzzerOn = false;
    }
    buzzerAlarmWasActive = false;
    return;
  }

  if (!buzzerAlarmWasActive) {
    tone(ALERT_BUZZER_PIN, kBuzzerFrequencyHz);
    buzzerOn = true;
    buzzerAlarmWasActive = true;
    lastBuzzerToggleAt = now;
    return;
  }

  const uint32_t duration = buzzerOn ? kBuzzerBeepDurationMs : kBuzzerPauseDurationMs;
  if (now - lastBuzzerToggleAt < duration) {
    return;
  }

  buzzerOn = !buzzerOn;
  lastBuzzerToggleAt = now;
  if (buzzerOn) {
    tone(ALERT_BUZZER_PIN, kBuzzerFrequencyHz);
  } else {
    noTone(ALERT_BUZZER_PIN);
  }
}

#ifdef WOKWI_SIMULATION
void updateTrayIndicators(uint32_t now) {
  const bool blinkOn = now % 1000 < 500;
  for (size_t index = 0; index < kMaxTrayCount; index += 1) {
    const bool lowStock = trays[index].config.active
        && trays[index].lowStockLatched;
    trayIndicators.setPixelColor(
        index,
        lowStock && blinkOn ? trayIndicators.Color(255, 0, 0) : 0);
  }
  trayIndicators.show();
}
#endif

void publishStatus(bool online) {
  if (!mqttClient.connected()) {
    return;
  }
  JsonDocument payload;
  payload["schema"] = kSchemaVersion;
  payload["deviceId"] = INVENTORY_DEVICE_ID;
  payload["activeTrayCount"] = activeTrayCount;
  payload["online"] = online;
#ifdef WOKWI_SIMULATION
  payload["source"] = "simulation";
#else
  payload["source"] = "real";
#endif
  payload["uptimeMs"] = millis();
  String json;
  serializeJson(payload, json);
  mqttClient.publish(statusTopic.c_str(), json.c_str(), true);
}

void publishConfigAck(const TrayConfig& config, bool applied, const char* message) {
  if (!mqttClient.connected()) {
    return;
  }
  JsonDocument payload;
  payload["schema"] = kSchemaVersion;
  payload["deviceId"] = INVENTORY_DEVICE_ID;
  payload["trayId"] = config.id;
  payload["configVersion"] = config.version;
  payload["applied"] = applied;
  payload["message"] = message;
  payload["timestampMs"] = millis();
  String json;
  serializeJson(payload, json);
  mqttClient.publish(configAckTopic.c_str(), json.c_str(), false);
}

bool applyConfig(TrayConfig& config, JsonDocument& document) {
  const char* name = document["name"] | config.name.c_str();
  const char* sku = document["sku"] | config.sku.c_str();
  const float itemMass = document["itemMassGrams"] | config.itemMassGrams;
  const float tareWeight = document["tareWeightGrams"] | config.tareWeightGrams;
  const uint32_t maxCapacity = document["maxCapacityUnits"] | config.maxCapacityUnits;
  const float lowThreshold = document["lowThresholdPercent"] | config.lowThresholdPercent;
  const float recoveryThreshold = document["recoveryThresholdPercent"] | config.recoveryThresholdPercent;

  if (itemMass <= 0.0f || tareWeight < 0.0f || maxCapacity == 0
      || lowThreshold < 0.0f || recoveryThreshold <= lowThreshold || recoveryThreshold > 100.0f
      || name[0] == '\0' || sku[0] == '\0') {
    return false;
  }

  config.name = name;
  config.sku = sku;
  config.itemMassGrams = itemMass;
  config.tareWeightGrams = tareWeight;
  config.maxCapacityUnits = maxCapacity;
  config.lowThresholdPercent = lowThreshold;
  config.recoveryThresholdPercent = recoveryThreshold;
  config.version = document["configVersion"] | (config.version + 1);
  config.active = document["active"] | config.active;
  return true;
}

void mqttCallback(char* topic, byte* payload, unsigned int length) {
#ifdef WOKWI_SIMULATION
  if (strcmp(topic, kWokwiLoadTopic) == 0) {
    JsonDocument command;
    const DeserializationError error = deserializeJson(command, payload, length);
    if (error) {
      trays[0].simulatedLoadReceived = true;
      trays[0].simulatedSensorValid = false;
      trays[0].lastSensorError = "Invalid web simulation command";
      return;
    }

    const String trayId = command["trayId"] | INVENTORY_DEVICE_ID;
    const int trayIndex = findTrayIndex(trayId);
    if (trayIndex < 0 || !trays[trayIndex].config.active) {
      Serial.printf("[WOKWI] Ignoring load command for inactive/unknown tray %s\n", trayId.c_str());
      return;
    }
    TrayRuntime& tray = trays[trayIndex];
    tray.simulatedSensorValid = command["sensorValid"] | true;
    tray.simulatedGrossWeightGrams = command["grossWeightGrams"] | 0.0f;
    tray.simulatedLoadReceived = true;
    return;
  }
#endif

#ifdef WOKWI_SIMULATION
  const String incomingTopic(topic);
  const String configPrefix = String(kWokwiTopicPrefix) + "config/";
  if (!incomingTopic.startsWith(configPrefix) || !incomingTopic.endsWith("/set")) {
    return;
  }
#else
  if (configTopic != topic) return;
#endif

  JsonDocument document;
  const DeserializationError error = deserializeJson(document, payload, length);
  if (error) {
    publishConfigAck(trays[0].config, false, "invalid_json");
    return;
  }

  const String trayId = document["id"] | INVENTORY_DEVICE_ID;
  const int trayIndex = findTrayIndex(trayId);
  if (trayIndex < 0) {
    publishConfigAck(trays[0].config, false, "unknown_tray");
    return;
  }

  TrayConfig& config = trays[trayIndex].config;
  const bool wasActive = config.active;
  if (!applyConfig(config, document)) {
    publishConfigAck(config, false, "invalid_config");
    return;
  }

  TrayRuntime& tray = trays[trayIndex];
  if (!config.active) {
    tray.lowStockLatched = false;
    tray.sensorValid = false;
    tray.lastSensorError = "Tray inactive";
  } else if (!wasActive) {
    tray.sensorValid = false;
    tray.lastSensorError = "Waiting for sample";
  }
  refreshActiveTrayCount();
  if (displayPage > activeTrayCount) displayPage = activeTrayCount;
  publishStatus(true);
  publishConfigAck(config, true, "applied");
  drawDisplay();
}

void reconnectWifi() {
  if (WiFi.status() == WL_CONNECTED || strlen(WIFI_SSID) == 0) {
    return;
  }

  const uint32_t now = millis();
  if (now - lastWifiAttemptAt < kWifiRetryIntervalMs) {
    return;
  }

  lastWifiAttemptAt = now;
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
#ifdef WOKWI_SIMULATION
  Serial.println("[WOKWI] Connecting to Wokwi-GUEST...");
#endif
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void reconnectMqtt() {
  if (WiFi.status() != WL_CONNECTED || mqttClient.connected()) {
    return;
  }

  const uint32_t now = millis();
  if (now - lastMqttAttemptAt < kReconnectIntervalMs) {
    return;
  }
  lastMqttAttemptAt = now;

  JsonDocument willPayload;
  willPayload["schema"] = kSchemaVersion;
  willPayload["deviceId"] = INVENTORY_DEVICE_ID;
  willPayload["online"] = false;
  willPayload["source"] = "real";
  String willJson;
  serializeJson(willPayload, willJson);

  String clientId = String("inventory-") + INVENTORY_DEVICE_ID + "-" + String(ESP.getEfuseMac(), HEX);
  const bool connected = strlen(MQTT_USERNAME) == 0
      ? mqttClient.connect(clientId.c_str(), statusTopic.c_str(), 1, true, willJson.c_str())
      : mqttClient.connect(clientId.c_str(), MQTT_USERNAME, MQTT_PASSWORD,
                           statusTopic.c_str(), 1, true, willJson.c_str());
  if (!connected) {
#ifdef WOKWI_SIMULATION
    Serial.printf("[WOKWI] MQTT connect failed, state=%d\n", mqttClient.state());
#endif
    return;
  }

  mqttClient.subscribe(configTopic.c_str(), 1);
#ifdef WOKWI_SIMULATION
  mqttClient.subscribe(kWokwiLoadTopic, 1);
  Serial.printf("[WOKWI] MQTT connected to %s:%d; subscribed %s and %s\n",
                MQTT_HOST, MQTT_PORT, configTopic.c_str(), kWokwiLoadTopic);
#endif
  publishStatus(true);
  mqttWasConnected = true;
}

String utcTimestamp() {
  const time_t now = time(nullptr);
  if (now < 1700000000) {
    return String();
  }
  struct tm utc;
  gmtime_r(&now, &utc);
  char buffer[25];
  strftime(buffer, sizeof(buffer), "%Y-%m-%dT%H:%M:%SZ", &utc);
  return String(buffer);
}

void sampleLoadCell(size_t index) {
  TrayRuntime& tray = trays[index];
  if (!tray.config.active) return;
#ifdef WOKWI_SIMULATION
  if (tray.simulatedLoadReceived) {
    if (!tray.simulatedSensorValid || !isfinite(tray.simulatedGrossWeightGrams)) {
      tray.sensorValid = false;
      tray.lastSensorError = "Simulated sensor error";
      return;
    }
    tray.netWeightGrams = tray.simulatedGrossWeightGrams - tray.config.tareWeightGrams;
  } else
#endif
  {
    if (!tray.loadCell.is_ready()) {
      tray.sensorValid = false;
      tray.lastSensorError = "HX711 not ready";
      return;
    }

#ifdef WOKWI_SIMULATION
    tray.netWeightGrams = tray.loadCell.get_units(1);
#else
    tray.netWeightGrams = tray.loadCell.get_units(5);
#endif
  }
  if (!isfinite(tray.netWeightGrams) || tray.netWeightGrams < -5.0f) {
    tray.sensorValid = false;
    tray.lastSensorError = "Invalid weight";
    return;
  }

  tray.netWeightGrams = max(0.0f, tray.netWeightGrams);
  const float grossWeightGrams = tray.netWeightGrams + tray.config.tareWeightGrams;
  const float maxGrossWeight = tray.config.tareWeightGrams
      + tray.config.maxCapacityUnits * tray.config.itemMassGrams * 1.1f;
  if (grossWeightGrams > maxGrossWeight) {
    tray.sensorValid = false;
    tray.lastSensorError = "Over capacity";
    return;
  }

  tray.sensorValid = true;
  tray.lastSensorError = "";
  tray.estimatedQuantity = min(
      static_cast<int32_t>(tray.config.maxCapacityUnits),
      static_cast<int32_t>(lroundf(tray.netWeightGrams / tray.config.itemMassGrams)));
  tray.stockPercent = min(100.0f, 100.0f * tray.estimatedQuantity / tray.config.maxCapacityUnits);

  if (!tray.lowStockLatched && tray.stockPercent < tray.config.lowThresholdPercent) {
    tray.lowStockLatched = true;
  } else if (tray.lowStockLatched && tray.stockPercent >= tray.config.recoveryThresholdPercent) {
    tray.lowStockLatched = false;
  }

#ifdef WOKWI_SIMULATION
  Serial.printf("[WOKWI] %s net=%.1fg units=%ld stock=%.1f%% low=%d\n",
                tray.config.id.c_str(),
                tray.netWeightGrams,
                static_cast<long>(tray.estimatedQuantity),
                tray.stockPercent,
                tray.lowStockLatched ? 1 : 0);
#endif
}

void publishTelemetry(size_t index) {
  if (!mqttClient.connected()) {
    return;
  }
  const TrayRuntime& tray = trays[index];
  if (!tray.config.active) return;

  JsonDocument payload;
  payload["schema"] = kSchemaVersion;
  payload["deviceId"] = INVENTORY_DEVICE_ID;
  payload["trayId"] = tray.config.id;
#ifdef WOKWI_SIMULATION
  payload["source"] = "simulation";
#else
  payload["source"] = "real";
#endif
  payload["sensorValid"] = tray.sensorValid;
  payload["grossWeightGrams"] = tray.sensorValid
      ? tray.netWeightGrams + tray.config.tareWeightGrams
      : 0.0f;
  payload["netWeightGrams"] = tray.sensorValid ? tray.netWeightGrams : 0.0f;
  payload["quantity"] = tray.sensorValid ? tray.estimatedQuantity : 0;
  payload["stockPercent"] = tray.sensorValid ? tray.stockPercent : 0.0f;
  payload["timestamp"] = utcTimestamp();
  payload["uptimeMs"] = millis();
  payload["health"] = tray.sensorValid ? "online" : "sensor_error";
  payload["actuatorLed"] = tray.lowStockLatched ? "blinking" : "off";
  String json;
  serializeJson(payload, json);
#ifdef WOKWI_SIMULATION
  mqttClient.publish(telemetryTopic.c_str(), json.c_str(), false);
#else
  const String trayTopic = String("inventory/") + tray.config.id + "/telemetry";
  mqttClient.publish(trayTopic.c_str(), json.c_str(), false);
#endif
}

void printCalibrationHelp() {
  Serial.println("Serial calibration commands:");
  Serial.println("  tare              zero the empty tray/load-cell platform");
  Serial.println("  calibrate <grams> place a known mass, then calculate the HX711 factor");
  Serial.println("  read              print raw counts and calibrated grams");
  Serial.println("  help              show this message");
}

void processSerialCommand(char* command) {
  if (command[0] == '\0') {
    return;
  }
  if (strcmp(command, "help") == 0) {
    printCalibrationHelp();
    return;
  }
  HX711& loadCell = trays[0].loadCell;
  if (!loadCell.is_ready()) {
    Serial.println("HX711 is not ready; check power and DT/SCK wiring.");
    return;
  }
  if (strcmp(command, "tare") == 0) {
    Serial.println("Taring... remove all stock and keep the empty tray on the load cell.");
    loadCell.tare(10);
    trays[0].sensorValid = true;
    trays[0].lastSensorError = "";
    Serial.println("Tare complete.");
    return;
  }
  if (strncmp(command, "calibrate ", 10) == 0) {
    char* end = nullptr;
    const float knownMassGrams = strtof(command + 10, &end);
    if (end == command + 10 || knownMassGrams <= 0.0f || !isfinite(knownMassGrams)) {
      Serial.println("Usage: calibrate <known mass in grams>");
      return;
    }

    Serial.println("Keep the known mass centered on the empty tray platform.");
    const long rawCounts = loadCell.get_value(10);
    const float calibrationFactor = static_cast<float>(rawCounts) / knownMassGrams;
    if (rawCounts == 0 || !isfinite(calibrationFactor)) {
      Serial.println("Calibration failed; check the load cell and try a heavier known mass.");
      return;
    }

    loadCell.set_scale(calibrationFactor);
    Serial.printf("Calibration factor: %.6f\n", calibrationFactor);
    Serial.printf("Copy to secrets.h: #define HX711_CALIBRATION_FACTOR %.6ff\n", calibrationFactor);
    Serial.println("Restart after saving the factor to make it persistent.");
    return;
  }
  if (strcmp(command, "read") == 0) {
    const long rawCounts = loadCell.get_value(5);
    const float weightGrams = loadCell.get_units(5);
    Serial.printf("raw_counts=%ld net_weight_g=%.2f\n", rawCounts, weightGrams);
    return;
  }
  Serial.println("Unknown command. Type help.");
}

void handleSerialCommands() {
  while (Serial.available() > 0) {
    const int incoming = Serial.read();
    if (incoming < 0 || incoming == '\r') {
      continue;
    }
    if (incoming == '\n') {
      serialCommandBuffer[serialCommandLength] = '\0';
      processSerialCommand(serialCommandBuffer);
      serialCommandLength = 0;
      continue;
    }
    if (serialCommandLength < sizeof(serialCommandBuffer) - 1) {
      serialCommandBuffer[serialCommandLength++] = static_cast<char>(incoming);
    } else {
      serialCommandLength = 0;
      Serial.println("Command too long. Type help.");
    }
  }
}
}  // namespace

void setup() {
  Serial.begin(115200);
  Serial.setTimeout(50);
  printCalibrationHelp();
#ifdef WOKWI_SIMULATION
  trayIndicators.begin();
  trayIndicators.setBrightness(48);
  trayIndicators.clear();
  trayIndicators.show();
#else
  pinMode(ALERT_LED_PIN, OUTPUT);
  digitalWrite(ALERT_LED_PIN, LOW);
#endif
  pinMode(ALERT_BUZZER_PIN, OUTPUT);
  digitalWrite(ALERT_BUZZER_PIN, LOW);

  Wire.begin(OLED_SDA_PIN, OLED_SCL_PIN);
  display.begin();
  display.setFont(u8g2_font_6x12_tf);
  display.drawStr(0, 14, "RACK/30 - ESP32");
  display.drawStr(0, 34, "Dat khay rong de tare");
  display.sendBuffer();

  for (size_t index = 0; index < kMaxTrayCount; index += 1) {
    TrayRuntime& tray = trays[index];
    tray.config.id = trayIdForIndex(index);
    tray.config.active = index == 0;
    if (index > 0) {
      tray.config.name = String("Khay linh kien M3 ") + String(index + 1);
      tray.config.sku = String("M3-WASHER-") + String(index + 1);
    }
    tray.loadCell.begin(kHx711DoutPins[index], kHx711SckPins[index]);
    tray.loadCell.set_scale(HX711_CALIBRATION_FACTOR);
#ifdef WOKWI_SIMULATION
    if (tray.loadCell.wait_ready_timeout(250)) {
      tray.loadCell.tare(2);
      tray.sensorValid = true;
    } else {
      tray.sensorValid = false;
      tray.lastSensorError = "HX711 not ready";
    }
#else
    if (tray.loadCell.wait_ready_timeout(3000)) {
      tray.loadCell.tare(10);
      tray.sensorValid = true;
    } else {
      tray.sensorValid = false;
      tray.lastSensorError = "HX711 not ready";
    }
#endif
  }

  telemetryTopic = topicFor("telemetry");
  statusTopic = topicFor("status");
#ifdef WOKWI_SIMULATION
  configTopic = String(kWokwiTopicPrefix) + "config/+/set";
#else
  configTopic = topicFor("config/set");
#endif
  configAckTopic = topicFor("config/ack");

  mqttClient.setServer(MQTT_HOST, MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  mqttClient.setBufferSize(512);
  WiFi.mode(WIFI_STA);
  if (strlen(WIFI_SSID) > 0) {
    configTime(0, 0, "pool.ntp.org", "time.nist.gov");
#ifdef WOKWI_SIMULATION
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD, 6);
#else
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
#endif
    lastWifiAttemptAt = millis();
  }

  drawDisplay();
}

void loop() {
  const uint32_t now = millis();
  handleSerialCommands();
  reconnectWifi();
  reconnectMqtt();

  if (mqttClient.connected()) {
    mqttClient.loop();
  }

  const bool alarmActive = anyLowStock();
  updateBuzzer(now, alarmActive);

  if (now - lastSampleAt >= kTelemetryIntervalMs) {
    lastSampleAt = now;
    for (size_t index = 0; index < kMaxTrayCount; index += 1) {
      if (!trays[index].config.active) continue;
      sampleLoadCell(index);
      publishTelemetry(index);
    }
  }

  if (now - lastDisplayAt >= kDisplayIntervalMs) {
    lastDisplayAt = now;
#ifdef WOKWI_SIMULATION
    updateTrayIndicators(now);
#else
    if (anyLowStock()) {
      digitalWrite(ALERT_LED_PIN, !digitalRead(ALERT_LED_PIN));
    } else {
      digitalWrite(ALERT_LED_PIN, LOW);
    }
#endif
    drawDisplay();
  }

  if (now - lastDisplayPageAt >= kDisplayPageIntervalMs) {
    lastDisplayPageAt = now;
    displayPage = (displayPage + 1) % (activeTrayCount + 1);
    drawDisplay();
  }

  if (mqttWasConnected && !mqttClient.connected()) {
    mqttWasConnected = false;
  }
}