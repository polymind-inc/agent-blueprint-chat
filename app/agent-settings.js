const connectionFields = ['protocol', 'endpointUrl', 'scope'];

export function sameAgentConnection(left, right) {
  return connectionFields.every(field => left[field] === right[field]);
}

export function protocolLabel(protocol) {
  return protocol === 'a2a' ? 'A2A v1.0' : 'Responses API';
}
