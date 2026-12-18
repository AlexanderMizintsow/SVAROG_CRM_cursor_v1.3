import DealerDetailsEditor from './DealerDetailsEditor'

const EditCompanyDetailsInfo = ({ companyId, companyData, onClose }) => (
  <DealerDetailsEditor
    companyId={companyId}
    companyData={companyData}
    onClose={onClose}
    section="all"
  />
)

export default EditCompanyDetailsInfo
