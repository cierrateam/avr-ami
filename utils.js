function extractUUID(inputString) {
    const uuidPattern = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i;
    const match = inputString ? inputString.match(uuidPattern) : null;
    return match ? match[0] : null;
}

function channelListToPlainObject(channelsMap) {
    if (!channelsMap) {
        return [];
    }

    return [...channelsMap.entries()].map(([name, data]) => ({
        name,
        ...data,
    }));
}

module.exports = {
    extractUUID,
    channelListToPlainObject,
};