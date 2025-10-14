/**
 * index.js
 * This file is the main entrypoint for the application.
 * @author  Giuseppe Careri
 * @see https://www.gcareri.com
 */
const express = require("express");
const Ami = require("asterisk-manager");
const { extractUUID, channelListToPlainObject } = require("./utils");

require("dotenv").config();

const app = express();
app.use(express.json());

const callsByLinkedId = new Map();
const callsByUuid = new Map();

const ensureCall = (linkedid) => {
  if (!linkedid) {
    throw new Error("Missing linkedid in AMI event");
  }

  if (!callsByLinkedId.has(linkedid)) {
    callsByLinkedId.set(linkedid, {
      linkedid,
      uuid: null,
      channels: new Map(),
      variables: {},
      bridge: null,
      holdEvents: [],
      parking: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  return callsByLinkedId.get(linkedid);
};

const registerUuid = (call, uuid) => {
  if (!uuid) {
    return;
  }

  if (call.uuid && call.uuid !== uuid) {
    callsByUuid.delete(call.uuid);
  }

  call.uuid = uuid;
  call.variables.uuid = uuid;
  callsByUuid.set(uuid, call);
  call.updatedAt = new Date().toISOString();
};

const removeCall = (call) => {
  if (!call) {
    return;
  }

  callsByLinkedId.delete(call.linkedid);
  if (call.uuid) {
    callsByUuid.delete(call.uuid);
  }
};

const findCallByUuid = (uuid) => {
  if (!uuid) {
    return null;
  }

  return callsByUuid.get(uuid) || null;
};

const getPrimaryChannel = (call) => {
  return (
    call.variables.caller_channel ||
    call.variables.channel ||
    [...call.channels.keys()][0]
  );
};

const sanitizeCall = (call) => {
  if (!call) {
    return null;
  }

  return {
    uuid: call.uuid,
    linkedid: call.linkedid,
    channels: channelListToPlainObject(call.channels),
    variables: call.variables,
    bridge: call.bridge,
    parking: call.parking,
    holdEvents: call.holdEvents,
    createdAt: call.createdAt,
    updatedAt: call.updatedAt,
  };
};

const ami = new Ami(
  process.env.AMI_PORT || "5038",
  process.env.AMI_HOST || "host.docker.internal",
  process.env.AMI_USERNAME || "avr",
  process.env.AMI_PASSWORD,
  true
);
ami.keepConnected();

ami.on("newchannel", (event) => {
  try {
    const call = ensureCall(event.linkedid);
    call.channels.set(event.channel, {
      name: event.channel,
      state: event.channelstate,
      stateDesc: event.channelstatedesc,
      callerIdNum: event.calleridnum,
      callerIdName: event.calleridname,
    });

    if (!call.variables.channel) {
      call.variables.channel = event.channel;
    }

    call.updatedAt = new Date().toISOString();
  } catch (error) {
    console.error("Error handling newchannel event", error.message);
  }
});

ami.on("newexten", (event) => {
  try {
    const call = ensureCall(event.linkedid);

    if (event.application && event.application.toLowerCase() === "audiosocket") {
      const uuid = extractUUID(event.appdata);
      registerUuid(call, uuid);
      call.variables.audiosocket = event.appdata;
    }

    if (event.application && event.application.toLowerCase() === "set") {
      if (event.appdata && event.appdata.includes("UUID")) {
        const uuid = event.appdata.split("=")[1];
        registerUuid(call, uuid);
      }

      if (event.appdata && event.appdata.startsWith("AVR_")) {
        const [rawName, value] = event.appdata.split("=");
        const name = rawName.replace("AVR_", "").toLowerCase();
        call.variables[name] = value;
      }
    }

    call.updatedAt = new Date().toISOString();
  } catch (error) {
    console.error("Error handling newexten event", error.message);
  }
});

ami.on("varset", (event) => {
  try {
    const call = ensureCall(event.linkedid);
    const variableName = (event.variable || "").toLowerCase();
    call.variables[variableName] = event.value;
    call.updatedAt = new Date().toISOString();
  } catch (error) {
    console.error("Error handling varset event", error.message);
  }
});

ami.on("bridge", (event) => {
  const call = findCallByUuid(event.bridgeuniqueid) || ensureCall(event.linkedid);
  call.bridge = {
    channel1: event.channel1,
    channel2: event.channel2,
    state: event.bridgestate,
    createdAt: new Date().toISOString(),
  };
  call.updatedAt = new Date().toISOString();
});

ami.on("hold", (event) => {
  try {
    const call = ensureCall(event.linkedid);
    if (!Array.isArray(call.holdEvents)) {
      call.holdEvents = [];
    }
    call.holdEvents.push({
      channel: event.channel,
      musicClass: event.musicclass,
      state: event.state,
      createdAt: new Date().toISOString(),
    });
    call.updatedAt = new Date().toISOString();
  } catch (error) {
    console.error("Error handling hold event", error.message);
  }
});

ami.on("hangup", (event) => {
  const call = callsByLinkedId.get(event.linkedid);
  if (!call) {
    return;
  }

  call.channels.delete(event.channel);
  call.updatedAt = new Date().toISOString();

  if (call.channels.size === 0) {
    removeCall(call);
  }
});

const respondNotFound = (res, uuid) => {
  res.status(404).json({ message: `Call with UUID ${uuid} not found` });
};

const handleHangup = async (req, res) => {
  const { uuid } = req.body;
  const call = findCallByUuid(uuid);

  if (!call) {
    return respondNotFound(res, uuid);
  }

  const primaryChannel = getPrimaryChannel(call);

  if (!primaryChannel) {
    return res.status(404).json({ message: "No channel available to hang up" });
  }

  try {
    await ami.action({
      action: "Hangup",
      channel: primaryChannel,
    });

    res.status(200).json({ message: `Hangup dispatched for ${uuid}` });
  } catch (error) {
    console.error("AMI hangup failed", error.message);
    res.status(500).json({ message: "Error communicating with Asterisk" });
  }
};

const handleTransfer = async (req, res) => {
  const { uuid, exten, context, priority } = req.body;
  const call = findCallByUuid(uuid);

  if (!call) {
    return respondNotFound(res, uuid);
  }

  const primaryChannel = getPrimaryChannel(call);

  if (!primaryChannel) {
    return res.status(404).json({ message: "No channel available for redirect" });
  }

  try {
    await ami.action({
      action: "Redirect",
      channel: primaryChannel,
      context: context || "demo",
      exten,
      priority: priority || 1,
    });

    call.updatedAt = new Date().toISOString();

    res.status(200).json({
      message: `Redirect dispatched for ${uuid}`,
      call: sanitizeCall(call),
    });
  } catch (error) {
    console.error("AMI redirect failed", error.message);
    res.status(500).json({ message: "Error communicating with Asterisk" });
  }
};

const handleOriginate = async (req, res) => {
  const { callerid, channel, exten, context, priority, variable } = req.body;

  if (!channel || !exten) {
    return res.status(422).json({ message: "channel and exten are required" });
  }

  try {
    const action = {
      action: "Originate",
      channel,
      exten,
      context: context || "demo",
      priority: priority || 1,
      callerid: callerid || "Agent Voice Response <avr>",
      async: true,
    };

    if (variable) {
      action.variable = variable;
    }

    await ami.action(action);

    res.status(200).json({ message: "Originate dispatched" });
  } catch (error) {
    console.error("AMI originate failed", error.message);
    res.status(500).json({ message: "Error communicating with Asterisk" });
  }
};

const handleVariables = (req, res) => {
  const { uuid } = req.body;

  if (!uuid) {
    const lastCall = [...callsByLinkedId.values()].pop();
    if (!lastCall) {
      return res.status(404).json({ message: "No calls found" });
    }
    return res.status(200).json(sanitizeCall(lastCall));
  }

  const call = findCallByUuid(uuid);

  if (!call) {
    return respondNotFound(res, uuid);
  }

  res.status(200).json(sanitizeCall(call));
};

const handlePark = async (req, res) => {
  const { uuid, parking_extension, moh_class, context, priority } = req.body;
  const call = findCallByUuid(uuid);

  if (!call) {
    return respondNotFound(res, uuid);
  }

  if (!parking_extension) {
    return res.status(422).json({ message: "parking_extension is required" });
  }

  const primaryChannel = getPrimaryChannel(call);

  if (!primaryChannel) {
    return res.status(404).json({ message: "No channel available for parking" });
  }

  try {
    await ami.action({
      action: "Redirect",
      channel: primaryChannel,
      context: context || "transfer-hold",
      exten: parking_extension,
      priority: priority || 1,
    });

    call.parking = {
      extension: parking_extension,
      musicOnHoldClass: moh_class || null,
      createdAt: new Date().toISOString(),
    };
    call.variables.parking_extension = parking_extension;
    call.variables.moh_class = moh_class;
    call.variables.caller_channel = primaryChannel;
    call.updatedAt = new Date().toISOString();

    res.status(200).json({
      message: `Parking dispatched for ${uuid}`,
      call: sanitizeCall(call),
    });
  } catch (error) {
    console.error("AMI park failed", error.message);
    res.status(500).json({ message: "Error communicating with Asterisk" });
  }
};

const handleBridge = async (req, res) => {
  const { uuid, external_channel } = req.body;
  const call = findCallByUuid(uuid);

  if (!call) {
    return respondNotFound(res, uuid);
  }

  const primaryChannel = getPrimaryChannel(call);
  const externalChannel = external_channel || call.variables.external_channel;

  if (!primaryChannel || !externalChannel) {
    return res.status(422).json({ message: "Missing channels for bridge" });
  }

  try {
    await ami.action({
      action: "Bridge",
      channel1: primaryChannel,
      channel2: externalChannel,
      tone: "no",
      bridgestate: "mixing",
    });

    call.bridge = {
      channel1: primaryChannel,
      channel2: externalChannel,
      createdAt: new Date().toISOString(),
    };
    call.updatedAt = new Date().toISOString();

    res.status(200).json({
      message: `Bridge dispatched for ${uuid}`,
      call: sanitizeCall(call),
    });
  } catch (error) {
    console.error("AMI bridge failed", error.message);
    res.status(500).json({ message: "Error communicating with Asterisk" });
  }
};

const handleBridgeBack = async (req, res) => {
  const { uuid, agent_extension, context, priority } = req.body;
  const call = findCallByUuid(uuid);

  if (!call) {
    return respondNotFound(res, uuid);
  }

  const targetExtension = agent_extension || call.variables.agent_extension;

  if (!targetExtension) {
    return res.status(422).json({ message: "agent_extension is required" });
  }

  const primaryChannel = getPrimaryChannel(call);

  if (!primaryChannel) {
    return res.status(404).json({ message: "No caller channel available" });
  }

  try {
    await ami.action({
      action: "Redirect",
      channel: primaryChannel,
      context: context || "demo",
      exten: targetExtension,
      priority: priority || 1,
    });

    if (call.variables.helper_channel) {
      try {
        await ami.action({
          action: "Hangup",
          channel: call.variables.helper_channel,
        });
      } catch (hangupError) {
        console.warn("Failed to hang up helper channel", hangupError.message);
      }
    }

    call.bridge = null;
    call.updatedAt = new Date().toISOString();

    res.status(200).json({
      message: `Caller redirected back to agent ${targetExtension}`,
      call: sanitizeCall(call),
    });
  } catch (error) {
    console.error("AMI bridge-back failed", error.message);
    res.status(500).json({ message: "Error communicating with Asterisk" });
  }
};

const handleSetExternalChannel = (req, res) => {
  const { uuid, external_channel } = req.body;
  const call = findCallByUuid(uuid);

  if (!call) {
    return respondNotFound(res, uuid);
  }

  if (!external_channel) {
    return res.status(422).json({ message: "external_channel is required" });
  }

  call.variables.external_channel = external_channel;
  call.updatedAt = new Date().toISOString();

  res.status(200).json({
    message: `External channel stored for ${uuid}`,
    call: sanitizeCall(call),
  });
};

const handleClearParking = (req, res) => {
  const { uuid } = req.body;
  const call = findCallByUuid(uuid);

  if (!call) {
    return respondNotFound(res, uuid);
  }

  call.parking = null;
  delete call.variables.parking_extension;
  delete call.variables.moh_class;
  call.updatedAt = new Date().toISOString();

  res.status(200).json({
    message: `Parking metadata cleared for ${uuid}`,
    call: sanitizeCall(call),
  });
};

app.post("/hangup", handleHangup);
app.post("/transfer", handleTransfer);
app.post("/originate", handleOriginate);
app.post("/variables", handleVariables);
app.post("/park", handlePark);
app.post("/bridge", handleBridge);
app.post("/bridge-back", handleBridgeBack);
app.post("/set-external-channel", handleSetExternalChannel);
app.post("/clear-parking", handleClearParking);

const port = process.env.PORT || 6006;
app.listen(port, () => {
  console.log(`Asterisk Manager Interface listening on port ${port}`);
});
