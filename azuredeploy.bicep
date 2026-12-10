targetScope = 'resourceGroup'

@description('Container app name. Use lowercase letters, numbers and single hyphens. Start with a letter and end with a letter or number.')
@minLength(2)
@maxLength(32)
param containerAppName string = 'agent-chat-${uniqueString(resourceGroup().id)}'

@description('Azure region that supports Container Apps Express.')
param location string = resourceGroup().location

@description('Resource ID of an existing subnet in the same region for Express environment VNet egress. Leave empty to use Azure-managed networking.')
param infrastructureSubnetId string = ''

@description('Public Linux amd64 container image. Use a versioned tag or digest to pin a specific build.')
@minLength(1)
param containerImage string = 'ghcr.io/polymind-inc/agent-blueprint-chat:latest'

@description('Directory (tenant) ID of the Microsoft Entra app registration.')
@minLength(36)
@maxLength(36)
param entraTenantId string

@description('Application (client) ID of the Microsoft Entra app registration.')
@minLength(36)
@maxLength(36)
param entraClientId string

@description('Client secret Value for the Microsoft Entra Web app registration.')
@secure()
@minLength(1)
param entraClientSecret string

var targetPort = 4317
var entraSecretName = 'entra-client-secret'
var registryVolumeName = 'agent-registry'

resource expressEnvironment 'Microsoft.App/managedEnvironments@2026-07-01' = {
  name: '${containerAppName}-env'
  location: location
  properties: {
    environmentMode: 'Express'
    ...(empty(infrastructureSubnetId) ? {} : {
      vnetConfiguration: {
        infrastructureSubnetId: infrastructureSubnetId
      }
    })
  }
}

resource containerApp 'Microsoft.App/containerApps@2026-07-01' = {
  name: containerAppName
  location: location
  properties: {
    environmentId: expressEnvironment.id
    configuration: {
      ingress: {
        external: true
        targetPort: targetPort
        transport: 'http'
        allowInsecure: false
      }
      secrets: [
        {
          name: entraSecretName
          value: entraClientSecret
        }
      ]
    }
    template: {
      volumes: [
        {
          name: registryVolumeName
          storageType: 'EmptyDir'
        }
      ]
      containers: [
        {
          name: 'web'
          image: containerImage
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          volumeMounts: [
            {
              volumeName: registryVolumeName
              mountPath: '/data'
            }
          ]
          env: [
            // Express can omit this metadata. The server uses it to enable hosted mode and verify the public hostname.
            {
              name: 'CONTAINER_APP_NAME'
              value: containerAppName
            }
            {
              name: 'CONTAINER_APP_ENV_DNS_SUFFIX'
              value: expressEnvironment.properties.defaultDomain
            }
            {
              name: 'ENTRA_TENANT_ID'
              value: entraTenantId
            }
            {
              name: 'ENTRA_CLIENT_ID'
              value: entraClientId
            }
            {
              name: 'ENTRA_CLIENT_SECRET'
              secretRef: entraSecretName
            }
          ]
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 1
      }
    }
  }
}

var appUrl = 'https://${containerApp.properties.configuration.ingress.fqdn}'

output webAppUrl string = appUrl
output entraRedirectUri string = '${appUrl}/auth/callback'
