import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { getStreamById, listStreams } from "../../db/database.js";
import { getPlaybackUrl, serializeStream } from "../streams/service.js";
function soapEnvelope(body) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing">
  <s:Body>${body}</s:Body>
</s:Envelope>`;
}
function getOperation(body) {
    const operations = [
        "GetSystemDateAndTime",
        "GetNetworkInterfaces",
        "GetDeviceInformation",
        "GetServices",
        "GetCapabilities",
        "GetScopes",
        "GetServiceCapabilities",
        "GetProfiles",
        "GetVideoSources",
        "GetStreamUri",
        "GetSnapshotUri"
    ];
    return operations.find((operation) => new RegExp(`<\\/?(?:\\w+:)?${operation}\\b`).test(body)) ?? "Unknown";
}
function getOnvifPath(app, streamId, suffix) {
    return app.config.appRole === "worker" ? `/onvif/${suffix}` : `/onvif/${streamId}/${suffix}`;
}
function getOnvifUrl(app, streamId, suffix) {
    return `${app.config.baseUrl}${getOnvifPath(app, streamId, suffix)}`;
}
function getOnvifStreams(app) {
    const streams = listStreams(app.db).filter((stream) => Boolean(stream.active));
    if (app.config.appRole === "worker") {
        return streams.filter((stream) => stream.id === app.config.workerStreamId);
    }
    return streams;
}
function resolveStreamId(app, streamId) {
    return app.config.appRole === "worker" ? app.config.workerStreamId : streamId ?? null;
}
function discoveryXml(app, streamId, relatesTo) {
    const endpoint = getOnvifUrl(app, streamId, "device_service");
    return `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
  <e:Header>
    <w:MessageID>urn:uuid:${randomUUID()}</w:MessageID>
    <w:RelatesTo>${relatesTo}</w:RelatesTo>
    <w:To>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</w:To>
    <w:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/ProbeMatches</w:Action>
  </e:Header>
  <e:Body>
    <d:ProbeMatches>
      <d:ProbeMatch>
        <w:EndpointReference>
          <w:Address>urn:uuid:${streamId}</w:Address>
        </w:EndpointReference>
        <d:Types>dn:NetworkVideoTransmitter</d:Types>
        <d:Scopes>onvif://www.onvif.org/name/${streamId}</d:Scopes>
        <d:XAddrs>${endpoint}</d:XAddrs>
        <d:MetadataVersion>1</d:MetadataVersion>
      </d:ProbeMatch>
    </d:ProbeMatches>
  </e:Body>
</e:Envelope>`;
}
function safeCompare(left, right) {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    if (leftBuffer.length !== rightBuffer.length) {
        return false;
    }
    return timingSafeEqual(leftBuffer, rightBuffer);
}
function parseBasicAuthHeader(header) {
    if (!header?.startsWith("Basic ")) {
        return null;
    }
    const encoded = header.slice(6).trim();
    if (!encoded) {
        return null;
    }
    try {
        const decoded = Buffer.from(encoded, "base64").toString("utf8");
        const separator = decoded.indexOf(":");
        if (separator < 0) {
            return null;
        }
        return {
            username: decoded.slice(0, separator),
            password: decoded.slice(separator + 1)
        };
    }
    catch {
        return null;
    }
}
function readAuthorizationHeader(header) {
    if (Array.isArray(header)) {
        return header[0];
    }
    return header;
}
function requireOnvifAuth(app, authorizationHeader) {
    if (!app.config.onvifPassword) {
        return true;
    }
    const credentials = parseBasicAuthHeader(readAuthorizationHeader(authorizationHeader));
    if (!credentials) {
        return false;
    }
    return safeCompare(credentials.username, app.config.onvifUsername) && safeCompare(credentials.password, app.config.onvifPassword);
}
export async function registerOnvifRoutes(app) {
    app.get("/api/onvif/endpoints", async (request, reply) => {
        if (!request.currentUser) {
            reply.code(401).send({ error: "Authentication required." });
            return;
        }
        reply.send({
            endpoints: getOnvifStreams(app).map((stream) => ({
                id: stream.id,
                active: Boolean(stream.active),
                ...serializeStream(stream, app.config).onvif
            }))
        });
    });
    const handleSoap = async (streamId, body, type) => {
        const resolvedStreamId = resolveStreamId(app, streamId ?? undefined);
        const stream = resolvedStreamId ? getStreamById(app.db, resolvedStreamId) : null;
        if (!stream) {
            return {
                code: 404,
                payload: soapEnvelope("<s:Fault><s:Reason><s:Text>Stream not found.</s:Text></s:Reason></s:Fault>")
            };
        }
        const streamView = serializeStream(stream, app.config);
        const playbackUrl = getPlaybackUrl(stream, app.config);
        const operation = getOperation(body);
        if (type === "device") {
            switch (operation) {
                case "GetSystemDateAndTime": {
                    const d = new Date();
                    return { code: 200, payload: soapEnvelope(`
                      <tds:GetSystemDateAndTimeResponse xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
                        <tds:SystemDateAndTime>
                          <tt:DateTimeType>Manual</tt:DateTimeType><tt:DaylightSavings>false</tt:DaylightSavings>
                          <tt:TimeZone><tt:TZ>UTC0</tt:TZ></tt:TimeZone>
                          <tt:UTCDateTime><tt:Time><tt:Hour>${d.getUTCHours()}</tt:Hour><tt:Minute>${d.getUTCMinutes()}</tt:Minute><tt:Second>${d.getUTCSeconds()}</tt:Second></tt:Time><tt:Date><tt:Year>${d.getUTCFullYear()}</tt:Year><tt:Month>${d.getUTCMonth()+1}</tt:Month><tt:Day>${d.getUTCDate()}</tt:Day></tt:Date></tt:UTCDateTime>
                        </tds:SystemDateAndTime>
                      </tds:GetSystemDateAndTimeResponse>`) };
                }
                case "GetNetworkInterfaces": {
                    const ip = new URL(app.config.baseUrl).hostname;
                    let nic;
                    try {
                        nic = Object.values(networkInterfaces()).flat().find(x => x.address === ip);
                    } catch (error) {
                        app.log.warn({ error }, "Could not enumerate camera interface");
                    }
                    if (!nic && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(process.env.CAMERA_MAC ?? "")) {
                        nic = { mac: process.env.CAMERA_MAC };
                    }
                    if (!nic) return { code: 500, payload: soapEnvelope("<s:Fault><s:Reason><s:Text>Camera interface unavailable</s:Text></s:Reason></s:Fault>") };
                    return { code: 200, payload: soapEnvelope(`
                      <tds:GetNetworkInterfacesResponse xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
                        <tds:NetworkInterfaces token="lan">
                          <tt:Enabled>true</tt:Enabled>
                          <tt:Info><tt:Name>LAN</tt:Name><tt:HwAddress>${nic.mac}</tt:HwAddress><tt:MTU>1500</tt:MTU></tt:Info>
                          <tt:IPv4><tt:Enabled>true</tt:Enabled><tt:Config><tt:Manual><tt:Address>${ip}</tt:Address><tt:PrefixLength>${nic.cidr?.split("/")[1] ?? process.env.CAMERA_PREFIX ?? "24"}</tt:PrefixLength></tt:Manual><tt:DHCP>false</tt:DHCP></tt:Config></tt:IPv4>
                        </tds:NetworkInterfaces>
                      </tds:GetNetworkInterfacesResponse>`) };
                }
                case "GetDeviceInformation":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
              <tds:GetDeviceInformationResponse xmlns:tds="http://www.onvif.org/ver10/device/wsdl">
                <tds:Manufacturer>Snapmaker</tds:Manufacturer>
                <tds:Model>${streamView.onvif.model}</tds:Model>
                <tds:FirmwareVersion>Virtual-0.2.3</tds:FirmwareVersion>
                <tds:SerialNumber>${stream.id}</tds:SerialNumber>
                <tds:HardwareId>U1-bridge</tds:HardwareId>
              </tds:GetDeviceInformationResponse>
            `)
                    };
                case "GetServices":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
              <tds:GetServicesResponse xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
                <tds:Service>
                  <tds:Namespace>http://www.onvif.org/ver10/device/wsdl</tds:Namespace>
                  <tds:XAddr>${getOnvifUrl(app, stream.id, "device_service")}</tds:XAddr>
                  <tds:Version><tt:Major>2</tt:Major><tt:Minor>0</tt:Minor></tds:Version>
                </tds:Service>
                <tds:Service>
                  <tds:Namespace>http://www.onvif.org/ver10/media/wsdl</tds:Namespace>
                  <tds:XAddr>${getOnvifUrl(app, stream.id, "media_service")}</tds:XAddr>
                  <tds:Version><tt:Major>2</tt:Major><tt:Minor>0</tt:Minor></tds:Version>
                </tds:Service>
              </tds:GetServicesResponse>
            `)
                    };
                case "GetCapabilities":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
              <tds:GetCapabilitiesResponse xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
                <tds:Capabilities>
                  <tt:Media XAddr="${getOnvifUrl(app, stream.id, "media_service")}" />
                  <tt:Device XAddr="${getOnvifUrl(app, stream.id, "device_service")}" />
                </tds:Capabilities>
              </tds:GetCapabilitiesResponse>
            `)
                    };
                case "GetScopes":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
              <tds:GetScopesResponse xmlns:tds="http://www.onvif.org/ver10/device/wsdl">
                <tds:Scopes>
                  <tt:ScopeDef xmlns:tt="http://www.onvif.org/ver10/schema">Fixed</tt:ScopeDef>
                  <tds:ScopeItem>onvif://www.onvif.org/name/${streamView.onvif.name}</tds:ScopeItem>
                </tds:Scopes>
                <tds:Scopes>
                  <tt:ScopeDef xmlns:tt="http://www.onvif.org/ver10/schema">Fixed</tt:ScopeDef>
                  <tds:ScopeItem>onvif://www.onvif.org/hardware/${streamView.onvif.hardwareId}</tds:ScopeItem>
                </tds:Scopes>
              </tds:GetScopesResponse>
            `)
                    };
                case "GetServiceCapabilities":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
              <tds:GetServiceCapabilitiesResponse xmlns:tds="http://www.onvif.org/ver10/device/wsdl">
                <tds:Capabilities />
              </tds:GetServiceCapabilitiesResponse>
            `)
                    };
            }
        }
        if (type === "media") {
            switch (operation) {
                case "GetServiceCapabilities":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
              <trt:GetServiceCapabilitiesResponse xmlns:trt="http://www.onvif.org/ver10/media/wsdl">
                <trt:Capabilities SnapshotUri="true" Rotation="false" VideoSourceMode="false" />
              </trt:GetServiceCapabilitiesResponse>
            `)
                    };
                case "GetProfiles":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
              <trt:GetProfilesResponse xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
                <trt:Profiles token="main" fixed="true">
                  <tt:Name>Snapmaker U1</tt:Name>
                  <tt:VideoSourceConfiguration token="source-config">
                    <tt:Name>Camera source</tt:Name><tt:UseCount>1</tt:UseCount>
                    <tt:SourceToken>source-${stream.id}</tt:SourceToken>
                    <tt:Bounds x="0" y="0" width="1280" height="720"/>
                  </tt:VideoSourceConfiguration>
                  <tt:VideoEncoderConfiguration token="encoder">
                    <tt:Name>H264</tt:Name><tt:UseCount>1</tt:UseCount><tt:Encoding>H264</tt:Encoding>
                    <tt:Resolution><tt:Width>1280</tt:Width><tt:Height>720</tt:Height></tt:Resolution>
                    <tt:Quality>5</tt:Quality>
                    <tt:RateControl><tt:FrameRateLimit>5</tt:FrameRateLimit><tt:EncodingInterval>1</tt:EncodingInterval><tt:BitrateLimit>1000</tt:BitrateLimit></tt:RateControl>
                    <tt:H264><tt:GovLength>10</tt:GovLength><tt:H264Profile>Baseline</tt:H264Profile></tt:H264>
                    <tt:Multicast><tt:Address><tt:Type>IPv4</tt:Type><tt:IPv4Address>0.0.0.0</tt:IPv4Address></tt:Address><tt:Port>0</tt:Port><tt:TTL>1</tt:TTL><tt:AutoStart>false</tt:AutoStart></tt:Multicast>
                    <tt:SessionTimeout>PT60S</tt:SessionTimeout>
                  </tt:VideoEncoderConfiguration>
                </trt:Profiles>
              </trt:GetProfilesResponse>
            `)
                    };
                case "GetVideoSources":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
              <trt:GetVideoSourcesResponse xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
                <trt:VideoSources token="source-${stream.id}">
                  <tt:Framerate>5</tt:Framerate>
                  <tt:Resolution>
                    <tt:Width>1280</tt:Width>
                    <tt:Height>720</tt:Height>
                  </tt:Resolution>
                </trt:VideoSources>
              </trt:GetVideoSourcesResponse>
            `)
                    };
                case "GetStreamUri":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
              <trt:GetStreamUriResponse xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
                <trt:MediaUri>
                  <tt:Uri>rtsp://${new URL(app.config.baseUrl).hostname}:8554/camera</tt:Uri>
                  <tt:InvalidAfterConnect>false</tt:InvalidAfterConnect>
                  <tt:InvalidAfterReboot>false</tt:InvalidAfterReboot>
                  <tt:Timeout>PT60S</tt:Timeout>
                </trt:MediaUri>
              </trt:GetStreamUriResponse>
            `)
                    };
                case "GetSnapshotUri":
                    return {
                        code: 200,
                        payload: soapEnvelope(`
                <trt:GetSnapshotUriResponse xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
                <trt:MediaUri>
                  <tt:Uri>${getOnvifUrl(app, stream.id, "snapshot")}</tt:Uri>
                  <tt:InvalidAfterConnect>false</tt:InvalidAfterConnect>
                  <tt:InvalidAfterReboot>false</tt:InvalidAfterReboot>
                  <tt:Timeout>PT5S</tt:Timeout>
                </trt:MediaUri>
              </trt:GetSnapshotUriResponse>
            `)
                    };
            }
        }
        return {
            code: 500,
            payload: soapEnvelope("<s:Fault><s:Reason><s:Text>Unsupported ONVIF action.</s:Text></s:Reason></s:Fault>")
        };
    };
    app.post("/onvif/:streamId/device_service", async (request, reply) => {
        if (!requireOnvifAuth(app, request.headers.authorization)) {
            reply.header("WWW-Authenticate", 'Basic realm="ONVIF", charset="UTF-8"').code(401).send();
            return;
        }
        const params = request.params;
        const body = typeof request.body === "string" ? request.body : String(request.body ?? "");
        const result = await handleSoap(params.streamId, body, "device");
        reply.type("application/soap+xml; charset=utf-8").code(result.code).send(result.payload);
    });
    app.post("/onvif/:streamId/media_service", async (request, reply) => {
        if (!requireOnvifAuth(app, request.headers.authorization)) {
            reply.header("WWW-Authenticate", 'Basic realm="ONVIF", charset="UTF-8"').code(401).send();
            return;
        }
        const params = request.params;
        const body = typeof request.body === "string" ? request.body : String(request.body ?? "");
        const result = await handleSoap(params.streamId, body, "media");
        reply.type("application/soap+xml; charset=utf-8").code(result.code).send(result.payload);
    });
    app.get("/onvif/:streamId/snapshot", async (request, reply) => {
        if (!requireOnvifAuth(app, request.headers.authorization)) {
            reply.header("WWW-Authenticate", 'Basic realm="ONVIF", charset="UTF-8"').code(401).send();
            return;
        }
        const params = request.params;
        const resolvedStreamId = resolveStreamId(app, params.streamId);
        const stream = resolvedStreamId ? getStreamById(app.db, resolvedStreamId) : null;
        if (!stream) {
            reply.code(404).type("text/plain; charset=utf-8").send("Snapshot not available.");
            return;
        }
        reply
            .type("image/svg+xml; charset=utf-8")
            .send(`
        <svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
          <rect width="1280" height="720" fill="#0f172a"/>
          <rect x="40" y="40" width="1200" height="640" rx="28" fill="#111c30" stroke="#334155" stroke-width="4"/>
          <text x="80" y="140" fill="#e2e8f0" font-family="Arial, sans-serif" font-size="44">UbiRSTP2ONVIF</text>
          <text x="80" y="210" fill="#93c5fd" font-family="Arial, sans-serif" font-size="30">${stream.name}</text>
          <text x="80" y="280" fill="#94a3b8" font-family="Arial, sans-serif" font-size="24">Snapshot placeholder</text>
          <text x="80" y="330" fill="#64748b" font-family="Arial, sans-serif" font-size="20">Configure a real snapshot proxy if your recorder requires still-image fetches.</text>
        </svg>
      `);
    });
    if (app.config.appRole === "worker") {
        app.post("/onvif/device_service", async (request, reply) => {
            if (!requireOnvifAuth(app, request.headers.authorization)) {
                reply.header("WWW-Authenticate", 'Basic realm="ONVIF", charset="UTF-8"').code(401).send();
                return;
            }
            const body = typeof request.body === "string" ? request.body : String(request.body ?? "");
            const result = await handleSoap(null, body, "device");
            reply.type("application/soap+xml; charset=utf-8").code(result.code).send(result.payload);
        });
        app.post("/onvif/media_service", async (request, reply) => {
            if (!requireOnvifAuth(app, request.headers.authorization)) {
                reply.header("WWW-Authenticate", 'Basic realm="ONVIF", charset="UTF-8"').code(401).send();
                return;
            }
            const body = typeof request.body === "string" ? request.body : String(request.body ?? "");
            const result = await handleSoap(null, body, "media");
            reply.type("application/soap+xml; charset=utf-8").code(result.code).send(result.payload);
        });
        app.get("/onvif/snapshot", async (request, reply) => {
            if (!requireOnvifAuth(app, request.headers.authorization)) {
                reply.header("WWW-Authenticate", 'Basic realm="ONVIF", charset="UTF-8"').code(401).send();
                return;
            }
            const stream = app.config.workerStreamId ? getStreamById(app.db, app.config.workerStreamId) : null;
            if (!stream) {
                reply.code(404).type("text/plain; charset=utf-8").send("Snapshot not available.");
                return;
            }
            try {
                const res = await fetch(process.env.SNAPSHOT_URL, { signal: AbortSignal.timeout(5000) });
                if (!res.ok) throw Error("Snapshot HTTP " + res.status);
                const jpeg = Buffer.from(await res.arrayBuffer());
                if (jpeg[0] !== 255 || jpeg[1] !== 216) throw Error("Not JPEG");
                reply.header("Cache-Control", "no-store").type("image/jpeg").send(jpeg);
            } catch (error) {
                app.log.warn({ error }, "Snapmaker snapshot failed");
                reply.code(502).type("text/plain").send("Snapshot unavailable");
            }
        });
    }
}
export function startOnvifDiscovery(app) {
    if (!app.config.onvifDiscoveryEnabled) {
        return null;
    }
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    socket.on("error", (error) => {
        app.log.warn({ error }, "ONVIF discovery socket error");
    });
    socket.on("message", (message, remote) => {
        const xml = message.toString("utf8");
        if (!xml.includes("Probe")) {
            return;
        }
        const relatesTo = xml.match(/<\w*:MessageID>(.*?)<\/\w*:MessageID>/)?.[1] ?? `urn:uuid:${randomUUID()}`;
        const streams = getOnvifStreams(app);
        for (const stream of streams) {
            socket.send(discoveryXml(app, stream.id, relatesTo), remote.port, remote.address);
        }
    });
    socket.bind(app.config.onvifDiscoveryPort, () => {
        try {
            socket.addMembership("239.255.255.250");
        }
        catch (error) {
            app.log.warn({ error }, "Unable to join ONVIF multicast group");
        }
        app.log.info({ port: app.config.onvifDiscoveryPort }, "ONVIF discovery listener started");
    });
    return socket;
}
