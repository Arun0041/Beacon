package in.beacon.app;

import android.Manifest;
import android.os.Build;
import android.util.Base64;

import androidx.annotation.NonNull;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.android.gms.nearby.Nearby;
import com.google.android.gms.nearby.connection.AdvertisingOptions;
import com.google.android.gms.nearby.connection.ConnectionInfo;
import com.google.android.gms.nearby.connection.ConnectionLifecycleCallback;
import com.google.android.gms.nearby.connection.ConnectionResolution;
import com.google.android.gms.nearby.connection.ConnectionsClient;
import com.google.android.gms.nearby.connection.DiscoveredEndpointInfo;
import com.google.android.gms.nearby.connection.DiscoveryOptions;
import com.google.android.gms.nearby.connection.EndpointDiscoveryCallback;
import com.google.android.gms.nearby.connection.Payload;
import com.google.android.gms.nearby.connection.PayloadCallback;
import com.google.android.gms.nearby.connection.PayloadTransferUpdate;
import com.google.android.gms.nearby.connection.Strategy;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Native P2P mesh transport using Google Nearby Connections (P2P_CLUSTER).
 * Automatically combines Bluetooth, BLE, and Wi-Fi Direct phone-to-phone
 * without requiring a Wi-Fi router, hotspot setup, or internet access.
 */
@CapacitorPlugin(
    name = "BeaconNearby",
    permissions = {
        @Permission(
            alias = "location",
            strings = {
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION
            }
        ),
        @Permission(
            alias = "bluetooth",
            strings = {
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.BLUETOOTH_ADVERTISE
            }
        ),
        @Permission(
            alias = "nearbyWifi",
            strings = {
                Manifest.permission.NEARBY_WIFI_DEVICES
            }
        )
    }
)
public class BeaconNearbyPlugin extends Plugin {
    private static final String SERVICE_ID = "in.beacon.app.mesh";

    private ConnectionsClient connectionsClient;
    private final Map<String, String> connectedPeers = new ConcurrentHashMap<>();
    private final Map<String, String> pendingNames = new ConcurrentHashMap<>();
    private String localEndpointName = "BeaconDevice";
    private boolean started = false;

    @Override
    public void load() {
        connectionsClient = Nearby.getConnectionsClient(getContext());
    }

    private String[] requiredAliases() {
        List<String> aliases = new ArrayList<>();
        aliases.add("location");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            aliases.add("bluetooth");
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            aliases.add("nearbyWifi");
        }
        return aliases.toArray(new String[0]);
    }

    private boolean hasNearbyPermissions() {
        for (String alias : requiredAliases()) {
            if (getPermissionState(alias) != PermissionState.GRANTED) {
                return false;
            }
        }
        return true;
    }

    @PluginMethod
    public void requestNearbyPermissions(PluginCall call) {
        if (hasNearbyPermissions()) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAliases(requiredAliases(), call, "onNearbyPermissionsResult");
    }

    @PermissionCallback
    private void onNearbyPermissionsResult(PluginCall call) {
        boolean granted = hasNearbyPermissions();
        if ("start".equals(call.getMethodName())) {
            if (granted) {
                startInternal(call);
            } else {
                call.reject("Nearby Bluetooth/Wi-Fi permissions denied");
            }
            return;
        }
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PluginMethod
    public void start(PluginCall call) {
        String name = call.getString("displayName", "BeaconDevice");
        String deviceId = call.getString("deviceId", "");
        if (deviceId != null && !deviceId.isEmpty()) {
            String shortId = deviceId.substring(0, Math.min(6, deviceId.length()));
            localEndpointName = name + "|" + shortId;
        } else {
            localEndpointName = name;
        }

        if (!hasNearbyPermissions()) {
            requestPermissionForAliases(requiredAliases(), call, "onNearbyPermissionsResult");
            return;
        }
        startInternal(call);
    }

    private void startInternal(PluginCall call) {
        if (started) {
            call.resolve();
            return;
        }
        started = true;

        AdvertisingOptions advOptions = new AdvertisingOptions.Builder()
            .setStrategy(Strategy.P2P_CLUSTER)
            .build();
        DiscoveryOptions discOptions = new DiscoveryOptions.Builder()
            .setStrategy(Strategy.P2P_CLUSTER)
            .build();

        connectionsClient.startAdvertising(
            localEndpointName,
            SERVICE_ID,
            connectionLifecycleCallback,
            advOptions
        );

        connectionsClient.startDiscovery(
            SERVICE_ID,
            endpointDiscoveryCallback,
            discOptions
        ).addOnSuccessListener(unused -> call.resolve())
         .addOnFailureListener(e -> {
             started = false;
             call.reject("Nearby discovery failed: " + e.getMessage());
         });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        started = false;
        if (connectionsClient != null) {
            connectionsClient.stopAdvertising();
            connectionsClient.stopDiscovery();
            connectionsClient.stopAllEndpoints();
        }
        connectedPeers.clear();
        pendingNames.clear();
        emitPeersChanged();
        call.resolve();
    }

    @PluginMethod
    public void connectedPeers(PluginCall call) {
        JSArray arr = new JSArray();
        for (Map.Entry<String, String> entry : connectedPeers.entrySet()) {
            JSObject obj = new JSObject();
            obj.put("id", entry.getKey());
            obj.put("name", entry.getValue());
            arr.put(obj);
        }
        JSObject ret = new JSObject();
        ret.put("peers", arr);
        call.resolve(ret);
    }

    @PluginMethod
    public void send(PluginCall call) {
        String peerId = call.getString("peerId");
        String dataB64 = call.getString("dataB64");
        if (peerId == null || dataB64 == null) {
            call.reject("Missing peerId or dataB64");
            return;
        }
        if (!connectedPeers.containsKey(peerId)) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            call.resolve(ret);
            return;
        }
        byte[] bytes = Base64.decode(dataB64, Base64.NO_WRAP);
        connectionsClient.sendPayload(peerId, Payload.fromBytes(bytes));
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void broadcast(PluginCall call) {
        String dataB64 = call.getString("dataB64");
        if (dataB64 == null) {
            call.reject("Missing dataB64");
            return;
        }
        byte[] bytes = Base64.decode(dataB64, Base64.NO_WRAP);
        List<String> targets = new ArrayList<>(connectedPeers.keySet());
        if (!targets.isEmpty()) {
            connectionsClient.sendPayload(targets, Payload.fromBytes(bytes));
        }
        JSObject ret = new JSObject();
        ret.put("count", targets.size());
        call.resolve(ret);
    }

    private void emitPeersChanged() {
        JSArray arr = new JSArray();
        for (Map.Entry<String, String> entry : connectedPeers.entrySet()) {
            JSObject obj = new JSObject();
            obj.put("id", entry.getKey());
            obj.put("name", entry.getValue());
            arr.put(obj);
        }
        JSObject data = new JSObject();
        data.put("peers", arr);
        notifyListeners("peersChanged", data);
    }

    private final EndpointDiscoveryCallback endpointDiscoveryCallback =
        new EndpointDiscoveryCallback() {
            @Override
            public void onEndpointFound(@NonNull String endpointId, @NonNull DiscoveredEndpointInfo info) {
                pendingNames.put(endpointId, info.getEndpointName());
                if (connectedPeers.containsKey(endpointId)) return;
                connectionsClient.requestConnection(
                    localEndpointName,
                    endpointId,
                    connectionLifecycleCallback
                );
            }

            @Override
            public void onEndpointLost(@NonNull String endpointId) {
                pendingNames.remove(endpointId);
            }
        };

    private final ConnectionLifecycleCallback connectionLifecycleCallback =
        new ConnectionLifecycleCallback() {
            @Override
            public void onConnectionInitiated(@NonNull String endpointId, @NonNull ConnectionInfo info) {
                pendingNames.put(endpointId, info.getEndpointName());
                connectionsClient.acceptConnection(endpointId, payloadCallback);
            }

            @Override
            public void onConnectionResult(@NonNull String endpointId, @NonNull ConnectionResolution result) {
                if (result.getStatus().isSuccess()) {
                    String name = pendingNames.getOrDefault(endpointId, "Nearby Peer");
                    connectedPeers.put(endpointId, name);
                    emitPeersChanged();
                } else {
                    pendingNames.remove(endpointId);
                }
            }

            @Override
            public void onDisconnected(@NonNull String endpointId) {
                connectedPeers.remove(endpointId);
                pendingNames.remove(endpointId);
                emitPeersChanged();
            }
        };

    private final PayloadCallback payloadCallback = new PayloadCallback() {
        @Override
        public void onPayloadReceived(@NonNull String endpointId, @NonNull Payload payload) {
            if (payload.getType() != Payload.Type.BYTES) return;
            byte[] bytes = payload.asBytes();
            if (bytes == null) return;
            JSObject data = new JSObject();
            data.put("peerId", endpointId);
            data.put("dataB64", Base64.encodeToString(bytes, Base64.NO_WRAP));
            notifyListeners("frame", data);
        }

        @Override
        public void onPayloadTransferUpdate(@NonNull String endpointId, @NonNull PayloadTransferUpdate update) {
            // Byte payloads arrive in a single atomic callback on Nearby Connections.
        }
    };
}
